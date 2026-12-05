// v2.1.17：打印编辑器数字输入「草稿 + ✓ 确认」、手机网页开单明细卡（规格/单位/金额）、App 开单界面样式（经典 / 紧凑）
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  ORDER_ENTRY_STYLE_DEFAULT, ORDER_ENTRY_STYLE_KEY, ORDER_ENTRY_STYLE_OPTIONS,
  normalizeOrderEntryStyle, readOrderEntryStyle, writeOrderEntryStyle,
} from '../app/src/lib/app-prefs.ts';
import { lineAmount, changeLineUnit } from '../app/src/lib/order-lines.ts';
import { parseNumberDraft, isNumberDraftDirty, editorNumberKeyAction } from '../../src/lib/editor-number-input.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const memStore = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), m }; };

test('开单界面样式：默认经典，老用户（无存储）不变；只接受 classic / compact', () => {
  assert.equal(ORDER_ENTRY_STYLE_DEFAULT, 'classic');
  assert.equal(ORDER_ENTRY_STYLE_KEY, 'jh.mobile.pref.orderEntryStyle');
  assert.deepEqual(ORDER_ENTRY_STYLE_OPTIONS.map((o) => o.label), ['经典', '紧凑(网页同款)']);
  const store = memStore();
  assert.equal(readOrderEntryStyle(store), 'classic');
  writeOrderEntryStyle('compact', store);
  assert.equal(store.m.get(ORDER_ENTRY_STYLE_KEY), 'compact');
  assert.equal(readOrderEntryStyle(store), 'compact');
  store.setItem(ORDER_ENTRY_STYLE_KEY, 'weird');
  assert.equal(readOrderEntryStyle(store), 'classic');
  assert.equal(normalizeOrderEntryStyle(undefined), 'classic');
  assert.equal(readOrderEntryStyle(null), 'compact', '无存储时用本次运行最后写入的值');
  const throwing = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
  // v2.1.18：存储不可用时退回本次运行的内存副本（最后一次写入），写入返回 false
  assert.equal(readOrderEntryStyle(throwing), 'compact');
  assert.equal(writeOrderEntryStyle('classic', throwing), false);
  assert.equal(readOrderEntryStyle(throwing), 'classic');
  const silentNoop = { getItem: () => 'classic', setItem: () => undefined };
  assert.equal(writeOrderEntryStyle('compact', silentNoop), false);
  assert.equal(readOrderEntryStyle(silentNoop), 'compact', '存储静默返回旧值时仍应立即应用本次选择');
});

test('App 紧凑明细卡：规格 / 单位（多单位可选）/ 数量 / 单价 / 金额 / 折扣% / 备注，沿用原有行逻辑', () => {
  const src = read('../app/src/components/LineItems.tsx');
  assert.match(src, /export function CompactLineCard/);
  assert.match(src, /useOrderEntryStyle\(\)/);
  for (const label of ['规格', '单位', '数量', '金额', '折扣%', '备注']) assert.match(src, new RegExp(`<label>${label}</label>`));
  assert.match(src, /<label>\{priceLabel\}<\/label>/);
  assert.match(src, /changeLineUnit\(item, unit, mode\)/);
  assert.match(src, /\+ 添加一行商品/);
  assert.doesNotMatch(src.slice(src.indexOf('export function CompactLineCard')), /小计/);
  // 不引入新的服务器接口
  assert.doesNotMatch(src, /api\.(get|post|put)\(['"`]\/api\/(?!products|customers)/);
  const css = read('../app/src/styles.css');
  assert.match(css, /\.cl-qpa \{ grid-template-columns: minmax\(0, \.8fr\) minmax\(0, 1fr\) minmax\(0, 1\.15fr\); \}/);
  assert.match(css, /\.cl-spec-unit \{ grid-template-columns: minmax\(0, 1fr\) 5\.5rem; \}/);
  assert.match(css, /\.cl-field \{ min-width: 0; \}/);
  const line = { key: 'k', productId: 'p', variantId: null, productName: '双炉', spec: '加厚', skuCode: '', barcode: '', unit: '个', unitRate: 1,
    unitOptions: [{ unit: '个', rate: 1 }, { unit: '箱', rate: 12 }], basePrice: 5, priceFromCustomer: false, qty: 3, unitPrice: 5, discountPercent: 90, stockQty: 10, remark: '' };
  assert.equal(lineAmount(line, true), 13.5);
  assert.equal(lineAmount(line, false), 15);
  const boxed = changeLineUnit(line, '箱', 'sale');
  assert.equal(boxed.unit, '箱');
  assert.equal(boxed.unitRate, 12);
});

test('设置页：显示设置中有「开单界面样式」两个选项，仅本机保存', () => {
  const mine = read('../app/src/pages/Mine.tsx');
  assert.match(mine, /开单界面样式/);
  assert.match(mine, /writeOrderEntryStyle\(value\)/);
  assert.match(mine, /role="radiogroup"/);
  const sales = read('../app/src/pages/SalesEditor.tsx');
  const purchases = read('../app/src/pages/Purchases.tsx');
  assert.match(sales, /<LineItemsEditor /);
  assert.match(purchases, /<LineItemsEditor /);
});

test('手机网页开单：明细卡显示规格、单位（可选）、数量、单价、金额，不再叫「小计」', () => {
  const sales = read('../../src/components/modules/SalesOrderEditor.tsx');
  const mobile = sales.slice(sales.indexOf('移动端自适应卡片行'), sales.indexOf('底部结算区'));
  for (const label of ['规格', '单位', '数量', '单价', '金额', '折扣%', '备注']) assert.ok(mobile.includes(`>${label}</span>`), label);
  assert.doesNotMatch(mobile, />小计</);
  assert.match(mobile, /data-mobile-unit-select/);
  assert.match(mobile, /getSalesUnitPrice\(option, row\.baseUnitPrice\)/);
  const purchase = read('../../src/components/modules/PurchasesView.tsx');
  assert.match(purchase, /data-mobile-purchase-lines/);
  assert.match(purchase, /renderPurchaseNameField\(row, idx\)/);
  assert.match(purchase, /hidden md:block border border-slate-200 rounded-sm overflow-x-auto/);
});

test('编辑器数字输入：输入过程不夹取，确认时才夹取；Enter 确认 / Esc 恢复', () => {
  // 用户输入「12」的第一步「1」不再被夹到 4.5：草稿只在确认时解析
  assert.equal(isNumberDraftDirty('1', 6), true);
  assert.deepEqual(parseNumberDraft('1', { min: 4.5, max: 60 }), { ok: true, value: 4.5, clamped: true });
  assert.deepEqual(parseNumberDraft('12', { min: 4.5, max: 60 }), { ok: true, value: 12, clamped: false });
  assert.equal(editorNumberKeyAction('Enter'), 'commit');
  assert.equal(editorNumberKeyAction('Escape'), 'revert');
  const editor = read('../../src/components/print/PrintTemplateEditor.tsx');
  assert.doesNotMatch(editor, /type="number"/);
});
