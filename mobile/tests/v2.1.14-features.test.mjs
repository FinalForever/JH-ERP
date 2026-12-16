/**
 * v2.1.14 回归：打印模板动态分页 / 表格下方内容紧随、针式连续纸精确页高、模板编辑器参考线与独立缩放、
 * App 设置（店铺信息去印章、商品详情库存流水开关、操作日志）。直接导入 TypeScript 源文件（Node 类型擦除）。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  PAPER_PRESETS, EXACT_PIN_FEED_HEIGHTS_MM, getBuiltinDefaultTemplates,
  paginatePrintTemplate, splitDynamicRows, dynamicRowsCapacity, computeDynamicFooterLayout, expectedPrintTableHeightMm,
} from '../../src/lib/print-template.ts';
import { cssMm, pdfPageCss, printSheetSizeCss } from '../../src/lib/print-layout.ts';
import {
  alignRects, centerGroupOnPage, distributeRects, editorContentRect, handlesForType, resizeRect, snapMove, snapResize,
} from '../../src/lib/print-editor-geometry.ts';
import { PREF_KEYS, readBoolPref, writeBoolPref } from '../app/src/lib/app-prefs.ts';
import { AUDIT_PAGE_SIZE, auditActionLabel, auditActionTone, auditQuery, isAuditForbidden } from '../app/src/lib/audit-logs.ts';
import { ApiError } from '../app/src/lib/api.ts';
import { ROUTE_PATTERNS, resolveRoute } from '../app/src/lib/router.ts';
import { shopSettingsPatch, SHOP_FIELDS } from '../app/src/lib/shop-settings.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const items = (n) => Array.from({ length: n }, (_, i) => ({ lineNo: i + 1, productName: '双炉', spec: '', skuCode: '', unit: '台', qty: 1, unitPrice: 1775, amount: 1775, remark: '' }));

function halfSalesTemplate(mut) {
  const base = getBuiltinDefaultTemplates().find((t) => t.docType === 'SALES_ORDER' && t.paperType === 'HALF');
  const tpl = JSON.parse(JSON.stringify(base));
  tpl.id = 't';
  const byId = Object.fromEntries(tpl.layoutJson.elements.map((e) => [e.id, e]));
  byId.el_table.fixedRowsEnabled = false;
  if (mut) mut(tpl, byId);
  return tpl;
}

/** 复现用户截图：不勾选固定行数，表格框按编辑器 2 行预览画成 30mm，结算行紧贴表格，备注/签收人画在偏下位置 */
const userLike = () => halfSalesTemplate((tpl, el) => {
  el.el_table.h = 30;
  el.el_settle_1.y = 69.5;
  el.el_remark.y = 112;
  el.el_sign.y = 112;
});

// ---------------------------------------------------------------- 动态分页

test('动态表格：二等分 241×139.7 上 6 行商品只占 1 页（修复前每页仅 2 行 → 3 页）', () => {
  const sheets = paginatePrintTemplate(userLike(), items(6));
  assert.equal(sheets.length, 1);
  assert.equal(sheets[0].items.length, 6);
  assert.equal(sheets[0].emptyPadCount, 0);
  // 表格下方的结算/备注/签收人随表格下移，最低点不压到页码
  const s = sheets[0];
  const layout = computeDynamicFooterLayout(s.tableElement ? userLike() : null, s.tableElement, s.footerElements, s.expectedTableHeightMm);
  const pageEl = s.footerElements.find((e) => e.id === 'el_page');
  assert.ok(layout.contentBottomMm <= pageEl.y, `content ${layout.contentBottomMm} overlaps page number ${pageEl.y}`);
  assert.equal(layout.offsets.el_page, undefined, '页码固定在底部');
  assert.ok(layout.offsets.el_settle_1 > 0, '结算行随表格下移');
  // 备注与结算行之间的大空白被压缩：备注紧随结算行（≤ 8mm）
  const settleBottom = 69.5 + layout.offsets.el_settle_1 + 5.5;
  assert.ok(112 + layout.offsets.el_remark - settleBottom <= 8.01);
});

test('动态表格：40 行合理分页 —— 每页排满、无空白页、合计 40 行、末页容纳结算/备注', () => {
  const tpl = userLike();
  const sheets = paginatePrintTemplate(tpl, items(40));
  const sizes = sheets.map((s) => s.items.length);
  assert.equal(sizes.reduce((a, b) => a + b, 0), 40);
  assert.ok(sizes.every((n) => n > 0));
  const table = tpl.layoutJson.elements.find((e) => e.type === 'table');
  const footer = tpl.layoutJson.elements.filter((e) => e.id !== table.id && e.y >= table.y);
  const cap = dynamicRowsCapacity(tpl, table, footer);
  assert.ok(cap >= 6, `capacity ${cap}`);
  assert.ok(sizes.every((n) => n <= cap));
  assert.equal(sheets.length, Math.ceil(40 / cap));
  assert.deepEqual(sheets.map((s) => s.pageNo), sizes.map((_, i) => i + 1));
  assert.ok(sheets.every((s) => s.totalPages === sheets.length));
});

test('动态表格：默认二等分模板 (表格框 54mm) 1 行 / 6 行 1 页，表格高度按行数推算', () => {
  const tpl = halfSalesTemplate();
  assert.equal(paginatePrintTemplate(tpl, items(1)).length, 1);
  assert.equal(paginatePrintTemplate(tpl, items(6)).length, 1);
  const table = tpl.layoutJson.elements.find((e) => e.type === 'table');
  assert.equal(expectedPrintTableHeightMm(table, 6), 6 * (6 + 3)); // 表头 + 6 行 + 小计 + 合计
});

test('固定行数（旧合并选项）：保持原行为（每页固定行数，不足补空行）', () => {
  const tpl = halfSalesTemplate((_, el) => { el.el_table.fixedRowsEnabled = true; el.el_table.fixedRows = 6; });
  const sheets = paginatePrintTemplate(tpl, items(13));
  assert.deepEqual(sheets.map((s) => [s.items.length, s.emptyPadCount]), [[6, 0], [6, 0], [1, 5]]);
});

test('splitDynamicRows：非末页排满、末页至少 1 行、不产生空白末页', () => {
  assert.deepEqual(splitDynamicRows(0, 7, 7), [0]);
  assert.deepEqual(splitDynamicRows(7, 7, 7), [7]);
  assert.deepEqual(splitDynamicRows(8, 7, 7), [7, 1]);
  assert.deepEqual(splitDynamicRows(20, 9, 7), [9, 9, 2]);
  assert.deepEqual(splitDynamicRows(10, 12, 7), [9, 1]);
});

test('模板编辑器：动态模式说明（v2.1.15 起「固定行数」「固定行高」拆为两个选项）', () => {
  const editor = read('../../src/components/print/PrintTemplateEditor.tsx');
  assert.match(editor, /<span>固定行数<\/span>/);
  assert.match(editor, /<span>固定行高<\/span>/);
  assert.match(editor, /表格下方的结算、备注、签收等内容紧随表格下移，排满一页才分页/);
  assert.doesNotMatch(editor, /<span>固定行数和行高<\/span>/);
});

// ---------------------------------------------------------------- 纸张精确尺寸

test('纸张尺寸：二等分 241×139.7（5.5in）、一等分 241×279.4（11in）、三等分 241×93.1（11/3in）、A4 210×297', () => {
  assert.deepEqual([PAPER_PRESETS.HALF.widthMm, PAPER_PRESETS.HALF.heightMm], [241, 139.7]);
  assert.deepEqual([PAPER_PRESETS.FULL.widthMm, PAPER_PRESETS.FULL.heightMm], [241, 279.4]);
  assert.deepEqual([PAPER_PRESETS.THIRD.widthMm, PAPER_PRESETS.THIRD.heightMm], [241, 93.1]);
  assert.deepEqual([PAPER_PRESETS.A4.widthMm, PAPER_PRESETS.A4.heightMm], [210, 297]);
  assert.equal(Math.round(5.5 * 25.4 * 1000) / 1000, 139.7);
  assert.equal(Math.round(11 * 25.4 * 1000) / 1000, 279.4);
  assert.ok(Math.abs(PAPER_PRESETS.THIRD.heightMm - (11 * 25.4) / 3) < 0.05);
  assert.equal(EXACT_PIN_FEED_HEIGHTS_MM.HALF, 139.7);
  for (const t of getBuiltinDefaultTemplates().filter((x) => x.paperType === 'HALF')) assert.equal(t.heightMm, 139.7);
  assert.match(PAPER_PRESETS.HALF.label, /241×139\.7mm/);
});

test('打印模板纸高按当前保存值读取，不再自动校正旧持久化纸高', () => {
  const renderer = read('../../src/components/print/PrintRenderer.tsx');
  assert.match(renderer, /const template = rawTemplate;/);
  assert.doesNotMatch(renderer, /withExactPaperSize/);
  const documents = read('../app/src/lib/documents.ts');
  assert.match(documents, /return data\.items;/);
  assert.doesNotMatch(documents, /withExactPaperSize/);
  const api = read('../../src/app/api/print-templates/route.ts');
  assert.match(api, /heightMm: Number\(t\.heightMm\)/);
});

test('打印 / PDF：@page 精确尺寸零边距，每页容器以毫米定高（不依赖像素取整）', () => {
  assert.equal(cssMm(139.7), '139.7mm');
  assert.equal(cssMm(0.1 + 0.2), '0.3mm');
  assert.equal(pdfPageCss(241, 139.7), '@page { size: 241mm 139.7mm; margin: 0; }');
  const sheet = printSheetSizeCss(241, 139.7);
  assert.match(sheet, /width: 241mm !important/);
  assert.match(sheet, /height: 139\.7mm !important/);
  assert.match(sheet, /max-height: 139\.7mm !important/);
  const layout = read('../../src/lib/print-layout.ts');
  assert.match(layout, /\.erp-print-sheet:not\(:last-child\) \{\s*page-break-after: always !important;\s*break-after: page !important;/);
  const pdfRoute = read('../../src/app/api/export/pdf/route.ts');
  assert.match(pdfRoute, /pdfPageCss\(widthMm, heightMm\)/);
  assert.match(pdfRoute, /printSheetSizeCss\(widthMm, heightMm\)/);
  const modal = read('../../src/components/PrintOrderModal.tsx');
  // v2.1.19：浏览器打印文档由 buildBrowserPrintDocument 生成（内部同样套用 printSheetSizeCss 毫米定高）
  assert.match(modal, /buildBrowserPrintDocument\(\{ styleCss: exportSnapshot\.styleCss, html: sheetHtml, widthMm: activeTemplate\.widthMm, heightMm: activeTemplate\.heightMm/);
  assert.match(layout, /\$\{printSheetSizeCss\(opts\.widthMm, opts\.heightMm\)\}/);
  const electron = read('../../desktop/main.js');
  assert.match(electron, /width: safeWidth \/ 25\.4,\s*height: safeHeight \/ 25\.4/);
  // v2.1.20：微米纸张尺寸在 desktop/print-options.js 生成（main.js 传 heightMm: safeHeight）
  assert.match(electron, /heightMm: safeHeight/);
  assert.match(read('../../desktop/print-options.js'), /height: Math\.round\(heightMm \* 1000\)/);
  const renderer = read('../../src/components/print/PrintRenderer.tsx');
  assert.match(renderer, /height: `\$\{template\.heightMm\}mm`/);
  const documents = read('../app/src/lib/documents.ts');
  assert.match(documents, /return data\.items;/);
});

// ---------------------------------------------------------------- 编辑器参考线 / 缩放 / 排列

const page = { widthMm: 241, heightMm: 139.7, content: { x: 19, y: 5, w: 203, h: 128.7 } };
const other = { id: 'o', x: 50, y: 40, w: 60, h: 10 };

test('智能参考线：左/右/上/下边、水平/垂直中心与其他元素对齐并吸附', () => {
  const left = snapMove({ x: 51, y: 80, w: 30, h: 6 }, [other], page, 1.5);
  assert.equal(left.dx, -1);
  assert.ok(left.guides.some((g) => g.axis === 'x' && g.pos === 50));
  const right = snapMove({ x: 79.2, y: 80, w: 30, h: 6 }, [other], page, 1.5); // 右边 109.2 → 110
  assert.equal(right.dx, 0.8);
  const hcenter = snapMove({ x: 64.6, y: 80, w: 30, h: 6 }, [other], page, 1.5); // 中心 79.6 → 80
  assert.equal(hcenter.dx, 0.4);
  assert.ok(hcenter.guides.some((g) => g.axis === 'x' && g.pos === 80 && g.kind === 'center'));
  const top = snapMove({ x: 150, y: 41.2, w: 30, h: 20 }, [other], page, 1.5);
  assert.equal(top.dy, -1.2);
  const vcenter = snapMove({ x: 150, y: 42.4, w: 30, h: 6 }, [other], page, 1.5); // 中心 45.4 → 45
  assert.equal(vcenter.dy, -0.4);
  const bottom = snapMove({ x: 150, y: 44.3, w: 30, h: 6 }, [other], page, 1.5); // 底 50.3 → 50
  assert.equal(bottom.dy, -0.3);
});

test('智能参考线：页面 / 内容区水平、垂直中心线吸附；超出阈值不吸附', () => {
  const center = snapMove({ x: 105, y: 100, w: 30, h: 10 }, [], page, 1.5); // 中心 120 → 页面中心 120.5
  assert.equal(center.dx, 0.5);
  assert.ok(center.guides.some((g) => g.axis === 'x' && g.kind === 'page' && g.pos === 120.5));
  const middle = snapMove({ x: 10, y: 64, w: 20, h: 10 }, [], page, 1.5); // 中心 69 → 内容区中心 69.35 / 纸张中心 69.85
  assert.equal(middle.dy, 0.35);
  const none = snapMove({ x: 140, y: 100, w: 10, h: 4 }, [other], page, 1);
  assert.deepEqual([none.dx, none.dy, none.guides.length], [0, 0, 0]);
  // 用户从标尺拖出的固定参考线优先
  const user = snapMove({ x: 30.6, y: 100, w: 10, h: 4 }, [], page, 1, { v: [30] });
  assert.equal(user.dx, -0.6);
});

test('独立缩放：四边只改宽或高，四角自由缩放，Shift 保持比例，横竖线只给长度控制点', () => {
  const base = { x: 10, y: 10, w: 40, h: 20 };
  assert.deepEqual(resizeRect(base, 'e', 10, 99), { x: 10, y: 10, w: 50, h: 20 });
  assert.deepEqual(resizeRect(base, 'w', -5, 99), { x: 5, y: 10, w: 45, h: 20 });
  assert.deepEqual(resizeRect(base, 's', 99, 6), { x: 10, y: 10, w: 40, h: 26 });
  assert.deepEqual(resizeRect(base, 'n', 99, 4), { x: 10, y: 14, w: 40, h: 16 });
  assert.deepEqual(resizeRect(base, 'se', 10, 2), { x: 10, y: 10, w: 50, h: 22 });
  assert.deepEqual(resizeRect(base, 'se', 10, 2, { keepRatio: true }), { x: 10, y: 10, w: 50, h: 25 });
  assert.deepEqual(resizeRect(base, 'nw', -10, 0, { keepRatio: true }), { x: 0, y: 5, w: 50, h: 25 });
  assert.deepEqual(resizeRect(base, 'e', -100, 0, { minW: 4 }).w, 4);
  assert.deepEqual(resizeRect(base, 'e', 500, 0, { bounds: { widthMm: 241, heightMm: 139.7 } }).w, 231);
  assert.deepEqual(handlesForType('line_h'), ['w', 'e']);
  assert.deepEqual(handlesForType('line_v'), ['n', 's']);
  assert.equal(handlesForType('text').length, 8);
  assert.equal(handlesForType('table').length, 8);
  // 缩放时移动的边吸附到其他元素的边
  const snapped = snapResize({ x: 10, y: 60, w: 99.4, h: 8 }, 'e', [other], page, 1.5);
  assert.equal(snapped.rect.w, 100);
  assert.equal(snapped.rect.x, 10);
});

test('排列：单选相对内容区居中 / 对齐，多选相对外包框，等距分布，整体页面居中', () => {
  const content = editorContentRect({ paperType: 'HALF', widthMm: 241, heightMm: 139.7, marginTop: 5, marginBottom: 6, marginLeft: 5, marginRight: 5 });
  assert.deepEqual(content, { x: 19, y: 5, w: 203, h: 128.7 });
  const [centered] = alignRects([{ x: 0, y: 0, w: 63, h: 8 }], 'hcenter', content);
  assert.equal(centered.x + centered.w / 2, 120.5);
  const [middle] = alignRects([{ x: 0, y: 0, w: 63, h: 8 }], 'vmiddle', content);
  assert.equal(middle.y, 65.35);
  const multi = alignRects([{ x: 10, y: 0, w: 20, h: 5 }, { x: 40, y: 9, w: 10, h: 5 }], 'right', content);
  assert.deepEqual(multi.map((r) => r.x), [30, 40]);
  const dist = distributeRects([{ x: 0, y: 0, w: 10, h: 5 }, { x: 15, y: 0, w: 10, h: 5 }, { x: 90, y: 0, w: 10, h: 5 }], 'x');
  assert.deepEqual(dist.map((r) => r.x), [0, 45, 90]);
  const group = centerGroupOnPage([{ x: 0, y: 0, w: 10, h: 5 }, { x: 20, y: 10, w: 10, h: 5 }], content, 'x');
  assert.deepEqual(group.map((r) => r.x), [105.5, 125.5]);
});

test('模板编辑器接入参考线、标尺、8 个控制点、位置尺寸输入与排列按钮；参考线随模板保存', () => {
  const editor = read('../../src/components/print/PrintTemplateEditor.tsx');
  for (const re of [/snapMove\(/, /snapResize\(/, /handlesForType\(el\.type\)/, /keepRatio: ev\.shiftKey/, /参考线吸附/, /标尺/,
    /页面水平居中/, /页面垂直居中/, /distributeSelected\('x'\)/, /arrangeSelected\(mode\)/, /位置与尺寸 \(mm\)/, /guides: userGuides/, /startGuideDrag/]) {
    assert.match(editor, re);
  }
  assert.doesNotMatch(editor, /alignSelectedBatch/);
  const create = read('../../src/app/api/print-templates/route.ts');
  assert.match(create, /guides: z\.object/);
  const imp = read('../../src/app/api/print-templates/import/route.ts');
  assert.match(imp, /guides: z\.object/);
});

// ---------------------------------------------------------------- App 设置

test('店铺信息不再有印章（与电脑版一致），只提交名称/电话/地址/Logo', () => {
  const page = read('../app/src/pages/ShopEdit.tsx');
  assert.doesNotMatch(page, /<span className="label">印章<\/span>/);
  assert.doesNotMatch(page, /shopStampUrl/);
  assert.deepEqual([...SHOP_FIELDS], ['shopName', 'shopPhone', 'shopAddress', 'shopLogoUrl']);
  const initial = { shopName: 'a', shopPhone: '', shopAddress: '', shopLogoUrl: null };
  assert.deepEqual(shopSettingsPatch(initial, { ...initial, shopStampUrl: '/x.png' }), {});
  const settings = read('../../src/components/modules/SettingsView.tsx');
  assert.doesNotMatch(settings, /label[^\n]*印章/);
});

test('商品详情库存流水：本机开关默认关闭；关闭或无 inventory.view 权限时不请求流水', () => {
  const mem = new Map();
  const store = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, v) };
  assert.equal(readBoolPref('showProductStockLog', store), false);
  writeBoolPref('showProductStockLog', true, store);
  assert.equal(mem.get(PREF_KEYS.showProductStockLog), '1');
  assert.equal(readBoolPref('showProductStockLog', store), true);
  writeBoolPref('showProductStockLog', false, store);
  assert.equal(readBoolPref('showProductStockLog', store), false);
  assert.equal(readBoolPref('showProductStockLog', null), false);
  const detail = read('../app/src/pages/Products.tsx');
  assert.match(detail, /readBoolPref\('showProductStockLog'\)/);
  // v2.1.91：本机偏好不能替代权限，流水请求与渲染需同时满足本机开关与 inventory.view
  assert.match(detail, /const canViewInventory = can\('inventory\.view'\)/);
  assert.match(detail, /const showStockLogSection = showStockLog && canViewInventory/);
  // v2.2.02：请求前先 setLogs(null) 进入加载态
  assert.match(detail, /if \(showStockLog && canViewInventory\) \{\s*setLogs\(null\);\s*api\.get/);
  assert.doesNotMatch(detail, /if \(showStockLog\) \{\s*api\.get/);
  assert.match(detail, /\{showStockLogSection \? \(/);
  const settings = read('../app/src/pages/Mine.tsx');
  assert.match(settings, /商品详情显示库存流水/);
  assert.match(settings, /writeBoolPref\('showProductStockLog', value\)/);
});

test('操作日志：设置页入口（管理员），调用 /api/audit-logs，筛选参数与服务器一致，403 显示权限不足', () => {
  assert.ok(ROUTE_PATTERNS.includes('/settings/audit-logs'));
  assert.equal(resolveRoute('#/settings/audit-logs').pattern, '/settings/audit-logs');
  assert.deepEqual(auditQuery({ startDate: '2026-12-01', endDate: '2026-12-03', userId: 'u1', category: 'sales', q: ' 作废 ' }, 2),
    { page: 2, pageSize: 20, startDate: '2026-12-01', endDate: '2026-12-03', userId: 'u1', category: 'sales', q: '作废' });
  assert.deepEqual(auditQuery({ startDate: '', endDate: '', userId: '', category: '', q: '' }, 1), { page: 1, pageSize: 20 });
  assert.equal(AUDIT_PAGE_SIZE, 20);
  assert.equal(auditActionLabel('SALES_VOID'), '作废销售单');
  assert.equal(auditActionTone('SALES_VOID'), 'red');
  assert.equal(auditActionTone('LOGIN_FAILED'), 'orange');
  assert.equal(auditActionTone('SALES_CREATE'), '');
  assert.equal(isAuditForbidden(new ApiError(403, 'x')), true);
  assert.equal(isAuditForbidden(new ApiError(500, 'x')), false);
  const server = read('../../src/app/api/audit-logs/route.ts');
  for (const key of ['startDate', 'endDate', 'userId', 'category', 'q']) assert.match(server, new RegExp(`sp\\.get\\('${key}'\\)`));
  const pageSrc = read('../app/src/pages/AuditLogs.tsx');
  assert.match(pageSrc, /api\.get<[^>]*>\('\/api\/audit-logs', auditQuery\(filters, page\)\)/);
  assert.match(pageSrc, /权限不足/);
  assert.match(pageSrc, /<LoadMore /);
  const settings = read('../app/src/pages/Mine.tsx');
  assert.match(settings, /navigate\('\/settings\/audit-logs'\)/);
});
