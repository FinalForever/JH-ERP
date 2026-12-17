import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import React, { useState } from 'react';
import type { SalesOrderRow } from '../src/lib/types';
import {
  canCloseWorkspaceTab,
  loadDocumentDetailById,
  replaceSalesCreationTabWithDetail,
  salesDetailTabKey,
  salesDetailTabTitle,
} from '../src/lib/document-navigation';
import { PersistentTabPanes } from '../src/components/PersistentTabPanes';

const project = process.cwd();
const workspaceSource = readFileSync(join(project, 'src/components/ErpWorkspace.tsx'), 'utf8');
const salesEditorSource = readFileSync(join(project, 'src/components/modules/SalesOrderEditor.tsx'), 'utf8');
const salesDetailSource = readFileSync(join(project, 'src/components/modules/SalesOrderDetailView.tsx'), 'utf8');
const purchasesSource = readFileSync(join(project, 'src/components/modules/PurchasesView.tsx'), 'utf8');
const financeSource = readFileSync(join(project, 'src/components/modules/FinanceOrderManager.tsx'), 'utf8');
const inventorySource = readFileSync(join(project, 'src/components/modules/InventoryView.tsx'), 'utf8');

const testRenderer = createRequire(import.meta.url)('react-test-renderer') as {
  act: (callback: () => void) => void;
  create: (node: React.ReactElement) => {
    root: {
      findByProps: (props: Record<string, unknown>) => { props: Record<string, any> };
      findAllByProps: (props: Record<string, unknown>) => Array<{ props: Record<string, any> }>;
    };
    update: (node: React.ReactElement) => void;
    unmount: () => void;
  };
};
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

type Tab = { key: string; title: string; closable: boolean; hasUnsavedChanges?: boolean; editingOrder?: SalesOrderRow | null };

function makeOrder(orderType: SalesOrderRow['orderType'], id = `id-${orderType.toLowerCase()}`): SalesOrderRow {
  return {
    id,
    orderNo: `DOC-${orderType}`,
    orderType,
    status: 'COMPLETED',
    orderDate: '2026-11-28T00:00:00.000Z',
    customerId: 'customer-created',
    customerName: '创建响应客户',
    salespersonId: null,
    salespersonName: '测试业务员',
    creatorName: '测试制单人',
    totalQty: 2,
    goodsAmount: 125,
    discountPercent: 100,
    discountedAmount: 125,
    freightAmount: 0,
    receivableAmount: 125,
    receivedAmount: 0,
    unpaidAmount: 125,
    paymentStatus: 'UNPAID',
    invoiceStatus: 'UNINVOICED',
    printStatus: 'UNPRINTED',
    accountId: null,
    deliveryCompany: null,
    trackingNo: null,
    deliveryAddress: null,
    receiverName: null,
    receiverPhone: null,
    remark: null,
    attachments: [],
    items: [{
      id: `line-${id}`,
      lineNo: 1,
      productId: 'product-created',
      productName: '创建响应商品',
      spec: 'XL',
      skuCode: 'SKU-XL',
      barcode: '123456',
      unit: '箱',
      unitRate: 12,
      qty: 2,
      unitPrice: 62.5,
      discountPercent: 100,
      amount: 125,
      remark: null,
    }],
  };
}

test('销售单、销售退货单、报价单分别把原新增标签改成对应 ID 的详情标签', () => {
  const orderTypes: SalesOrderRow['orderType'][] = ['SALE', 'RETURN', 'QUOTE'];
  const labels = ['查看销售单 DOC-SALE', '查看销售退货单 DOC-RETURN', '查看报价单 DOC-QUOTE'];

  for (const [index, orderType] of orderTypes.entries()) {
    const order = makeOrder(orderType);
    const untouchedPurchaseTab: Tab = { key: 'purchases', title: '进货管理', closable: true };
    const untouchedQuoteList: Tab = { key: 'sales-quote-list', title: '报价列表（含未保存筛选）', closable: true };
    const result = replaceSalesCreationTabWithDetail<Tab>([
      { key: 'sales-new', title: '新增销售单', closable: true, hasUnsavedChanges: true },
      untouchedPurchaseTab,
      untouchedQuoteList,
    ], 'sales-new', order);

    assert.equal(result.converted, true);
    assert.equal(result.activeKey, salesDetailTabKey(order.id));
    assert.equal(result.tabs.some((tab) => tab.key === 'sales-new'), false);
    const detailTab = result.tabs.find((tab) => tab.key === salesDetailTabKey(order.id));
    assert.ok(detailTab);
    assert.equal(detailTab.editingOrder?.orderType, orderType);
    assert.equal(detailTab.title, labels[index]);
    assert.equal(detailTab.hasUnsavedChanges, false);
    assert.equal(result.tabs.find((tab) => tab.key === 'purchases'), untouchedPurchaseTab);
    assert.equal(result.tabs.find((tab) => tab.key === 'sales-quote-list'), untouchedQuoteList);
    assert.equal(detailTab.editingOrder?.id, order.id);
    assert.equal(detailTab.editingOrder?.customerId, 'customer-created');
    assert.equal(detailTab.editingOrder?.items[0].unit, '箱');
  }
});

test('空白表单关闭不打扰；有未保存内容时必须确认，取消确认时保留标签草稿', () => {
  let confirmations = 0;
  const emptyTab: Tab = { key: 'sales-new', title: '新增销售单', closable: true };
  assert.equal(canCloseWorkspaceTab(emptyTab, () => { confirmations += 1; return false; }), true);
  assert.equal(confirmations, 0);

  const dirtyTab: Tab = { ...emptyTab, hasUnsavedChanges: true };
  assert.equal(canCloseWorkspaceTab(dirtyTab, () => { confirmations += 1; return false; }), false);
  assert.equal(confirmations, 1);
  assert.equal(dirtyTab.hasUnsavedChanges, true);
  assert.equal(dirtyTab.key, 'sales-new');
  assert.equal(canCloseWorkspaceTab(dirtyTab, () => { confirmations += 1; return true; }), true);
  assert.equal(confirmations, 2);

  assert.ok(workspaceSource.includes('canCloseWorkspaceTab(closingTab'));
  assert.ok(workspaceSource.includes('await appConfirm('));
  for (const source of [salesEditorSource, purchasesSource, financeSource, inventorySource]) {
    assert.ok(source.includes('onUnsavedChangesChange'), 'each document creation module must report dirty state');
  }
  const financeViewSource = readFileSync(join(project, 'src/components/modules/FinanceView.tsx'), 'utf8');
  assert.ok(financeViewSource.includes('onUnsavedChangesChange'));
});

test('创建详情使用准确的单据 ID 回载客户、金额、明细与单位，且不接受错 ID 响应', async () => {
  const created = makeOrder('RETURN', 'created-return-id');
  let requestedUrl = '';
  const fullDetail = { ...created, customerName: '按 ID 查询的客户', items: [{ ...created.items[0], unit: '托', unitRate: 24 }] };
  const fetcher = (async (input: RequestInfo | URL) => {
    requestedUrl = String(input);
    return { ok: true, json: async () => ({ order: fullDetail }) } as Response;
  }) as typeof fetch;

  const loaded = await loadDocumentDetailById('/api/sales', created.id, created, fetcher);
  assert.equal(requestedUrl, `/api/sales/${created.id}`);
  assert.equal(loaded.id, created.id);
  assert.equal(loaded.orderType, 'RETURN');
  assert.equal(loaded.customerName, '按 ID 查询的客户');
  assert.equal(loaded.receivableAmount, 125);
  assert.equal(loaded.items[0].unit, '托');
  assert.equal(loaded.items[0].unitRate, 24);

  const wrongIdFetcher = (async () => ({ ok: true, json: async () => ({ order: { ...fullDetail, id: 'a-different-document' } }) } as Response)) as typeof fetch;
  assert.equal((await loadDocumentDetailById('/api/sales', created.id, created, wrongIdFetcher)).id, created.id);
});

test('销售保存失败时表单不转换；成功回调只接收已创建的响应单据', () => {
  const failedResponse = salesEditorSource.indexOf("if (!res.ok) {");
  // v2.1.92：保存失败提示带上 HTTP 状态码（清单 9.14 两处保存 res.json() 兜底），锚定文案仍取 保存失败
  const errorReturn = salesEditorSource.indexOf('text: data.error || `保存失败（HTTP ${res.status}）`', failedResponse);
  const successCallback = salesEditorSource.indexOf('onSaved?.(data.order)');
  const formReset = salesEditorSource.indexOf('resetForm();', failedResponse);
  assert.ok(failedResponse >= 0 && errorReturn > failedResponse);
  assert.ok(successCallback > errorReturn);
  assert.ok(formReset > failedResponse);
  assert.ok(salesEditorSource.includes("if (!continueAfterSave && mode !== 'DRAFT' && !openPrintAfter) onSaved?.(data.order)"));
  assert.ok(workspaceSource.includes('replaceSalesCreationTabWithDetail(prev, tab.key, order)'));
  assert.ok(workspaceSource.includes('return transition.converted ? transition.tabs : prev;'));
  assert.ok(workspaceSource.includes('salesDetailTabKey(order.id)'));
  assert.ok(salesDetailSource.includes("loadDocumentDetailById('/api/sales', initialOrder.id, initialOrder)"));
  assert.ok(salesDetailSource.includes('detail.orderType === initialOrder.orderType'));
});

test('已存在的同一销售详情标签会去重更新，不会保留新增表单或错误单据类型', () => {
  const created = makeOrder('QUOTE', 'same-id');
  const stale = makeOrder('SALE', 'same-id');
  const existing: Tab = { key: salesDetailTabKey(stale.id), title: '查看销售单 OLD', closable: true, editingOrder: stale };
  const source: Tab = { key: 'sales-new-quote', title: '新增报价单', closable: true };
  const other: Tab = { key: 'inventory', title: '库存管理', closable: true };
  const result = replaceSalesCreationTabWithDetail<Tab>([source, existing, other], source.key, created);

  assert.equal(result.tabs.filter((tab) => tab.key === salesDetailTabKey(created.id)).length, 1);
  assert.equal(result.tabs.some((tab) => tab.key === source.key), false);
  assert.equal(result.tabs.find((tab) => tab.key === salesDetailTabKey(created.id))?.editingOrder?.orderType, 'QUOTE');
  assert.equal(result.tabs.find((tab) => tab.key === salesDetailTabKey(created.id))?.title, salesDetailTabTitle(created));
  assert.equal(result.tabs.find((tab) => tab.key === 'inventory'), other);
});

test('采购/进货创建成功后按返回 ID 进入详情；失败时保留原表单', async () => {
  const createdPurchase: { id: string; orderNo: string; supplierName: string; items: Array<{ unit?: string; unitRate?: number; qty?: number }> } = {
    id: 'purchase-created-id', orderNo: 'JHD-001', supplierName: '测试供应商', items: [],
  };
  let requestedUrl = '';
  const purchaseDetail = { ...createdPurchase, supplierName: '按 ID 回载的供应商', payableAmount: 99, items: [{ unit: '箱', unitRate: 12, qty: 1 }] };
  const fetcher = (async (input: RequestInfo | URL) => {
    requestedUrl = String(input);
    return { ok: true, json: async () => ({ order: purchaseDetail }) } as Response;
  }) as typeof fetch;
  const loaded = await loadDocumentDetailById('/api/purchases', createdPurchase.id, createdPurchase, fetcher);

  assert.equal(requestedUrl, '/api/purchases/purchase-created-id');
  assert.equal(loaded.id, createdPurchase.id);
  assert.equal(loaded.supplierName, '按 ID 回载的供应商');
  assert.equal(loaded.items[0].unit, '箱');
  assert.ok(purchasesSource.includes("loadDocumentDetailById('/api/purchases', savedOrder.id, savedOrder)"));
  assert.ok(purchasesSource.includes('setViewingOrder(detail)'));
  assert.ok(purchasesSource.includes("setMode('view')"));
  // v2.1.79：列表加载也判断 res.ok，文件里多处出现 `if (!res.ok) {`；
  // 这里按保存失败的具体文案锚定保存分支，避免与列表加载的错误分支混淆
  const purchaseFailureReturn = purchasesSource.indexOf('text: d.error || `进货入库单保存失败（HTTP ${res.status}）`');
  const purchaseFailure = purchasesSource.lastIndexOf('if (!res.ok) {', purchaseFailureReturn);
  const purchaseViewTransition = purchasesSource.indexOf("setMode('view')", purchaseFailureReturn);
  assert.ok(purchaseFailure >= 0 && purchaseFailureReturn > purchaseFailure);
  assert.ok(purchaseViewTransition > purchaseFailureReturn);
});

test('其他正式收付款单保存成功后继续进入对应单据详情，错误响应不切换页面', () => {
  const errorBranch = financeSource.indexOf('if (!res.ok) {', financeSource.indexOf('const savedOrder: FinanceOrderDetail | undefined = d.order;'));
  assert.ok(financeSource.includes('const savedOrder: FinanceOrderDetail | undefined = d.order;'));
  assert.ok(financeSource.includes('setDetailOrder(savedOrder);'));
  assert.ok(financeSource.includes("setMode('detail')"));
  assert.ok(financeSource.includes("kind: 'RECEIPT' | 'PAYMENT'"));
  assert.ok(errorBranch >= 0);
  assert.ok(financeSource.includes('if (!res.ok) {\n          setFormError(d.error || `保存失败（HTTP ${res.status}）`);\n          return;\n        }'));
});

test('库存盘点创建成功后展示保存响应中的盘点单详情，失败不离开盘点表单', () => {
  assert.ok(inventorySource.includes('if (res.ok && data.stocktake?.id)'));
  assert.ok(inventorySource.includes("setTab('stocktake-detail')"));
  assert.ok(inventorySource.includes('stocktakeDetail.items.map((item)'));
  assert.ok(inventorySource.includes('当前表单已保留'));
  const successAt = inventorySource.indexOf('if (res.ok && data.stocktake?.id)');
  const errorAt = inventorySource.indexOf("appAlert(data.error || '盘点保存失败，当前表单已保留')", successAt);
  assert.ok(errorAt > successAt);
});

test('多标签只替换当前销售新建 pane，其他已打开 pane 的未保存输入保持不变', () => {
  const otherTab: Tab = { key: 'purchase-form', title: '采购', closable: true };
  const initialTabs: Tab[] = [
    { key: 'sales-new-return', title: '新增销售退货单', closable: true },
    otherTab,
  ];
  function Pane({ tab }: { tab: Tab }) {
    const [value, setValue] = useState('');
    if (tab.key.startsWith('sales-view-')) {
      return React.createElement('div', { 'data-testid': 'converted-detail' }, `${tab.editingOrder?.orderType}:${tab.editingOrder?.orderNo}`);
    }
    return React.createElement('input', {
      'data-testid': `${tab.key}-input`,
      value,
      onChange: (event: { target: { value: string } }) => setValue(event.target.value),
    });
  }
  function render(tabs: Tab[], activeKey: string) {
    return React.createElement(PersistentTabPanes<Tab>, {
      tabs,
      activeKey,
      renderPane: (tab) => React.createElement(Pane, { tab }),
    });
  }

  let tree: ReturnType<typeof testRenderer.create>;
  testRenderer.act(() => { tree = testRenderer.create(render(initialTabs, 'sales-new-return')); });
  testRenderer.act(() => tree!.root.findByProps({ 'data-testid': 'sales-new-return-input' }).props.onChange({ target: { value: 'return draft to save' } }));
  testRenderer.act(() => tree!.root.findByProps({ 'data-testid': 'purchase-form-input' }).props.onChange({ target: { value: 'unsaved purchase draft' } }));

  const transition = replaceSalesCreationTabWithDetail<Tab>(initialTabs, 'sales-new-return', makeOrder('RETURN'));
  testRenderer.act(() => tree!.update(render(transition.tabs, transition.activeKey)));

  assert.equal(tree!.root.findByProps({ 'data-testid': 'converted-detail' }).props.children, 'RETURN:DOC-RETURN');
  assert.equal(tree!.root.findByProps({ 'data-testid': 'purchase-form-input' }).props.value, 'unsaved purchase draft');
  assert.equal(tree!.root.findByProps({ 'data-tab-pane': 'purchase-form' }).props.hidden, true);
  assert.throws(() => tree!.root.findByProps({ 'data-testid': 'sales-new-return-input' }));
  testRenderer.act(() => tree!.unmount());
});

test('创建成功详情的记录 ID 缺失或详情请求失败时保留创建响应，不拿其他单据顶替', async () => {
  const order = makeOrder('SALE', 'sales-fallback-id');
  const unavailableFetcher = (async (input: RequestInfo | URL) => {
    assert.equal(String(input), `/api/sales/${order.id}`);
    return { ok: false, json: async () => ({}) } as Response;
  }) as typeof fetch;
  assert.equal((await loadDocumentDetailById('/api/sales', order.id, order, unavailableFetcher)).id, order.id);
  assert.equal((await loadDocumentDetailById('/api/sales', order.id, { ...order, id: 'wrong-fallback' }, unavailableFetcher)).id, 'wrong-fallback');
});
