// v2.1.15：打印模板「固定行数」「固定行高」拆分、动态表格按行高精确分页 / 按实测行高分页、编辑器表格框收缩与下方内容贴附
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  getBuiltinDefaultTemplates, paginatePrintTemplate, dynamicRowsCapacity, dynamicRowsAvailableMm, splitDynamicRows,
  splitDynamicRowsByHeight, dynamicRowHeightsMm, expectedPrintTableHeightMm, computeDynamicFooterLayout,
  isTableRowsFixed, isTableRowHeightFixed, normalizeTableElementFlags, withExactPaperSize,
  syncDynamicTableLayout, expandTableForFixedRows, editorTableHeightMm, EDITOR_DYNAMIC_PREVIEW_ROWS,
} from '../../src/lib/print-template.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const items = (n) => Array.from({ length: n }, (_, i) => ({ lineNo: i + 1, productName: '双炉', spec: '', skuCode: '', unit: '台', qty: 1, unitPrice: 10, amount: 10, remark: '' }));

function tpl(mut) {
  const base = getBuiltinDefaultTemplates().find((t) => t.docType === 'SALES_ORDER' && t.paperType === 'HALF');
  const t = JSON.parse(JSON.stringify(base));
  t.id = 't';
  const el = Object.fromEntries(t.layoutJson.elements.map((e) => [e.id, e]));
  el.el_table.fixedRowsEnabled = false;
  delete el.el_table.fixedRowHeight;
  if (mut) mut(t, el);
  return t;
}
/** 用户截图：v2.1.14 合并选项未勾选，表格框仍是旧固定高度 57mm，结算/签收/备注在表格框下方 */
const userTemplate = () => tpl((t, el) => { el.el_table.h = 57; el.el_settle_1.y = 97; el.el_sign.y = 103.5; el.el_remark.y = 108.5; });

test('旧模板迁移：合并选项「固定行数和行高」→ 固定行数 + 固定行高（两个独立标志）', () => {
  assert.equal(normalizeTableElementFlags({ id: 't', type: 'table', x: 0, y: 0, w: 1, h: 1, fixedRowsEnabled: true, fixedRows: 6 }).fixedRowHeight, true);
  assert.equal(normalizeTableElementFlags({ id: 't', type: 'table', x: 0, y: 0, w: 1, h: 1, fixedRowsEnabled: false }).fixedRowHeight, false);
  assert.equal(normalizeTableElementFlags({ id: 't', type: 'table', x: 0, y: 0, w: 1, h: 1, fixedRowsEnabled: false, fixedRowHeight: true }).fixedRowHeight, true);
  const text = { id: 'x', type: 'text', x: 0, y: 0, w: 1, h: 1 };
  assert.equal(normalizeTableElementFlags(text), text);
  const legacy = tpl((t, el) => { el.el_table.fixedRowsEnabled = true; el.el_table.fixedRows = 6; });
  const migrated = withExactPaperSize(legacy);
  const table = migrated.layoutJson.elements.find((e) => e.type === 'table');
  assert.equal(table.fixedRowHeight, true);
  assert.equal(isTableRowsFixed(table), true);
  assert.equal(withExactPaperSize(migrated), migrated, '已迁移模板不再复制');
  assert.equal(isTableRowHeightFixed({ fixedRowsEnabled: false, fixedRowHeight: true }), true);
  assert.equal(isTableRowsFixed({ fixedRowsEnabled: false, fixedRows: 6 }), false);
  assert.equal(isTableRowsFixed({ fixedRowsEnabled: true, fixedRows: 0 }), false);
});

test('内置模板显式写出两个标志', () => {
  for (const t of getBuiltinDefaultTemplates()) {
    const table = t.layoutJson.elements.find((e) => e.type === 'table');
    if (table) assert.equal(typeof table.fixedRowHeight, 'boolean', t.name);
  }
});

test('动态行数 + 固定行高：每页行数 = 可用高度 ÷ 行高（精确整除，不再预留 0.6mm 导致少 1 行）', () => {
  // 构造可用高度恰为 9 × 6mm 的模板
  const t = tpl((t, el) => { el.el_table.fixedRowHeight = true; el.el_table.h = 18; el.el_settle_1.y = 58; el.el_remark.y = 66; el.el_sign.y = 66; });
  const table = t.layoutJson.elements.find((e) => e.type === 'table');
  const footer = t.layoutJson.elements.filter((e) => e.id !== table.id && e.y >= table.y);
  const avail = dynamicRowsAvailableMm(t, table, footer);
  const page = footer.find((e) => e.id === 'el_page');
  page.y = Math.round((page.y - (avail % 6)) * 1000) / 1000; // 让可用高度正好是 6 的整数倍
  const exactAvail = dynamicRowsAvailableMm(t, table, footer);
  assert.ok(Math.abs(exactAvail / 6 - Math.round(exactAvail / 6)) < 1e-6, `avail ${exactAvail}`);
  const n = Math.round(exactAvail / 6);
  assert.equal(dynamicRowsCapacity(t, table, footer), n);
  const sheets = paginatePrintTemplate(t, items(n));
  assert.equal(sheets.length, 1);
  assert.equal(sheets[0].items.length, n);
  assert.equal(paginatePrintTemplate(t, items(n + 1)).length, 2);
  // 行高改为 7.5：行数随之变化
  table.rowHeightMm = 7.5;
  assert.equal(dynamicRowsCapacity(t, table, footer), Math.floor((dynamicRowsAvailableMm(t, table, footer) + 0.01) / 7.5));
});

test('动态行数 + 不固定行高：按实测行高分页；未换行行（实测 ≈ 行高）与固定行高结果一致', () => {
  const t = tpl((t, el) => { el.el_table.fixedRowHeight = false; });
  const table = t.layoutJson.elements.find((e) => e.type === 'table');
  const footer = t.layoutJson.elements.filter((e) => e.id !== table.id && e.y >= table.y);
  const cap = dynamicRowsCapacity(t, table, footer);
  const plain = paginatePrintTemplate(t, items(40));
  const measuredFlat = paginatePrintTemplate(t, items(40), { measuredRowHeightsMm: Array(40).fill(6.05) });
  assert.deepEqual(measuredFlat.map((s) => s.items.length), plain.map((s) => s.items.length));
  assert.ok(plain.every((s) => s.items.length <= cap));
  // 每 3 行有 1 行换行成 2 行高（12mm）→ 每页行数变少，但每页表格高度都不超过可用高度
  const tall = Array.from({ length: 40 }, (_, i) => (i % 3 === 0 ? 12 : 6));
  const sheets = paginatePrintTemplate(t, items(40), { measuredRowHeightsMm: tall });
  assert.ok(sheets.length > plain.length);
  assert.equal(sheets.reduce((s, x) => s + x.items.length, 0), 40);
  const lastAvail = dynamicRowsAvailableMm(t, table, footer);
  let cursor = 0;
  for (const s of sheets) {
    const sum = tall.slice(cursor, cursor + s.items.length).reduce((a, b) => a + b, 0);
    cursor += s.items.length;
    assert.ok(sum <= lastAvail + 0.01 || s.items.length === 1, `page rows height ${sum}`);
    assert.equal(s.expectedTableHeightMm, Math.round((expectedPrintTableHeightMm(table, 0) + sum) * 100) / 100);
  }
  // 固定行高时忽略实测值
  const fixed = tpl((t, el) => { el.el_table.fixedRowHeight = true; });
  assert.deepEqual(paginatePrintTemplate(fixed, items(40), { measuredRowHeightsMm: tall }).map((s) => s.items.length), plain.map((s) => s.items.length));
});

test('splitDynamicRowsByHeight：等高时与 splitDynamicRows 一致，末页至少 1 行，无空白页', () => {
  for (const [total, nl, l] of [[0, 7, 7], [7, 7, 7], [8, 7, 7], [20, 9, 7], [10, 12, 7], [40, 8, 8]]) {
    assert.deepEqual(splitDynamicRowsByHeight(Array(total).fill(6), nl * 6, l * 6), splitDynamicRows(total, nl, l), `${total}/${nl}/${l}`);
  }
  assert.deepEqual(splitDynamicRowsByHeight([30, 30, 30], 20, 20), [1, 1, 1], '单行超高也独占一页，不死循环');
  assert.deepEqual(dynamicRowHeightsMm({ rowHeightMm: 6, fixedRowHeight: false }, 3, [6.05, 9, undefined]), [6, 9, 6]);
});

test('固定行数 + 不固定行高：仍每页固定行数补空行', () => {
  const t = tpl((t, el) => { el.el_table.fixedRowsEnabled = true; el.el_table.fixedRows = 5; el.el_table.fixedRowHeight = false; });
  assert.deepEqual(paginatePrintTemplate(t, items(7)).map((s) => [s.items.length, s.emptyPadCount]), [[5, 0], [2, 3]]);
});

test('编辑器：动态表格框收缩为 表头 + 1 行示例 + 本页小计 + 合计（v2.1.16 去掉空白行），下方内容按打印规则紧随', () => {
  const t = userTemplate();
  const synced = syncDynamicTableLayout(t, t.layoutJson.elements.map(normalizeTableElementFlags));
  const by = Object.fromEntries(synced.map((e) => [e.id, e]));
  assert.equal(EDITOR_DYNAMIC_PREVIEW_ROWS, 1);
  assert.equal(by.el_table.h, expectedPrintTableHeightMm(by.el_table, 1));
  assert.equal(by.el_table.h, 24); // 6mm × (表头 + 1 + 小计 + 合计)
  assert.equal(editorTableHeightMm(by.el_table), 24);
  // 结算行与表格的设计间距 3.5mm 保留
  assert.equal(by.el_settle_1.y, 36.5 + 24 + 3.5);
  assert.ok(by.el_sign.y >= by.el_settle_1.y + by.el_settle_1.h);
  assert.ok(by.el_remark.y > by.el_settle_1.y);
  // 页码不动
  assert.equal(by.el_page.y, t.layoutJson.elements.find((e) => e.id === 'el_page').y);
  // 与打印一致：打印 1 行单据时表格下方元素偏移为 0（编辑器位置即打印位置）
  const layout = computeDynamicFooterLayout(t, by.el_table, synced.filter((e) => e.id !== 'el_table' && e.y >= by.el_table.y), expectedPrintTableHeightMm(by.el_table, 1));
  for (const [id, off] of Object.entries(layout.offsets)) assert.ok(Math.abs(off) < 0.01, `${id} ${off}`);
  // 不动点
  assert.deepEqual(syncDynamicTableLayout(t, synced), synced);
  // 打印分页结果与同步前相同（编辑器排版不改变打印行为）
  const before = paginatePrintTemplate(t, items(30)).map((s) => s.items.length);
  const after = paginatePrintTemplate({ ...t, layoutJson: { elements: synced } }, items(30)).map((s) => s.items.length);
  assert.deepEqual(after, before);
});

test('编辑器：固定行数时不收缩；勾选固定行数时表格框扩到每页行数所需高度、下方内容下移', () => {
  const t = tpl((t, el) => { el.el_table.fixedRowsEnabled = true; el.el_table.fixedRows = 6; el.el_table.h = 54; });
  assert.equal(syncDynamicTableLayout(t, t.layoutJson.elements), t.layoutJson.elements);
  const dyn = syncDynamicTableLayout(t, t.layoutJson.elements.map((e) => (e.type === 'table' ? { ...e, fixedRowsEnabled: false } : e)));
  const dynBy = Object.fromEntries(dyn.map((e) => [e.id, e]));
  const expanded = expandTableForFixedRows(t, dyn.map((e) => (e.type === 'table' ? { ...e, fixedRowsEnabled: true } : e)), 6);
  const by = Object.fromEntries(expanded.map((e) => [e.id, e]));
  assert.equal(by.el_table.h, expectedPrintTableHeightMm(by.el_table, 6));
  assert.equal(by.el_settle_1.y, dynBy.el_settle_1.y + (by.el_table.h - dynBy.el_table.h));
  assert.equal(by.el_page.y, dynBy.el_page.y, '页码不动');
});

test('编辑器 / 渲染器接入：两个独立选项、迁移、动态表格只允许左右缩放、实测行高', () => {
  const editor = read('../../src/components/print/PrintTemplateEditor.tsx');
  assert.match(editor, /syncDynamicTableLayout\(tpl, raw\)/);
  assert.match(editor, /normalizeTableElementFlags/);
  assert.match(editor, /updateTable\(\{ fixedRowHeight: e\.target\.checked \}\)/);
  assert.match(editor, /expandTableForFixedRows/);
  assert.match(editor, /!dynamicTable \|\| handle === 'e' \|\| handle === 'w'/);
  const renderer = read('../../src/components/print/PrintRenderer.tsx');
  assert.match(renderer, /measuredRowHeightsMm/);
  assert.match(renderer, /isTableRowsFixed\(tableEl\)/);
  assert.match(renderer, /data-print-measure="rows"/);
  assert.doesNotMatch(renderer, /visibility: 'hidden'/, 'CSP 样式白名单不含 visibility');
});
