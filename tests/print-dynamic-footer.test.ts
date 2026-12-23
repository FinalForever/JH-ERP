import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  calculateDynamicPrintFooterOffsetMm,
  computeDynamicFooterLayout,
  PAPER_PRESETS,
  shouldMoveDynamicPrintFooterElement,
  type PrintElement,
} from '../src/lib/print-template';

const renderer = readFileSync('src/components/print/PrintRenderer.tsx', 'utf8');
// v2.1.20：webContents.print 选项集中在 desktop/print-options.js
const electronPrinter = readFileSync('desktop/main.js', 'utf8') + readFileSync('desktop/print-options.js', 'utf8');

function textElement(text: string): PrintElement {
  return { id: text, type: 'text', x: 10, y: 40, w: 100, h: 5, text };
}

test('非固定行数时按表格实测高度计算普通页脚偏移', () => {
  assert.equal(calculateDynamicPrintFooterOffsetMm(false, 54, 30), -24);
  assert.equal(calculateDynamicPrintFooterOffsetMm(false, 54, 60.25), 6.25);
  assert.equal(calculateDynamicPrintFooterOffsetMm(false, 54, null), 0);
});

test('固定行数模板和页码/页数脚注保持原位', () => {
  assert.equal(calculateDynamicPrintFooterOffsetMm(true, 54, 30), 0);
  assert.equal(shouldMoveDynamicPrintFooterElement(textElement('本单应收：{{receivable_amount}}'), false), true);
  assert.equal(shouldMoveDynamicPrintFooterElement(textElement('第{{page_no}}页 / 共{{page_total}}页'), false), false);
  assert.equal(shouldMoveDynamicPrintFooterElement(textElement('普通页脚'), true), false);
});

test('二等分纸预设为 139.7mm（5.5 英寸），渲染器测量表格并应用动态页脚偏移', () => {
  assert.equal(PAPER_PRESETS.HALF.heightMm, 139.7);
  assert.match(renderer, /tableMeasureRefs/);
  assert.match(renderer, /node\.offsetHeight/);
  assert.match(renderer, /computeDynamicFooterLayout/);
  assert.match(renderer, /sheet\.expectedTableHeightMm/);
  assert.match(electronPrinter, /heightMm = 139\.7/);
  assert.match(electronPrinter, /boundedNumber\(heightMm, 139\.7/);
  assert.match(electronPrinter, /printSheetSizeCss\(safeWidth, safeHeight\)/);
  assert.match(electronPrinter, /landscape: Boolean\(landscape\)/);
  assert.match(electronPrinter, /widthMm: safeWidth, heightMm: safeHeight/);
  assert.match(electronPrinter, /width: Math\.round\(widthMm \* 1000\), height: Math\.round\(heightMm \* 1000\)/);
  // 针式连续纸路径不得写入带数值尺寸的 @page { size: ... }（避免 Chromium 自动 90° 横转）；
  // 仅允许报表自适应宽度的横向开关输出 @page { size: landscape; }
  const electronPrinterWithoutReportLandscape = electronPrinter.replace(
    "${fitToPageWidth && landscape ? '@page { size: landscape; }' : ''}",
    '',
  );
  assert.doesNotMatch(electronPrinterWithoutReportLandscape, /@page\s*\{[^}]*size\s*:/i);
});

test('动态表格：表格下方元素紧随实际表格高度移动，页码固定', () => {
  const table: PrintElement = {
    id: 't', type: 'table', x: 10, y: 30, w: 200, h: 30,
    rowHeightMm: 6, headerRowHeightMm: 6, subtotalRowHeightMm: 6, totalRowHeightMm: 6, fixedRowHeight: false,
  };
  const settle: PrintElement = { id: 's', type: 'text', x: 10, y: 63, w: 200, h: 5, text: '本单应收' };
  const page: PrintElement = { id: 'p', type: 'text', x: 10, y: 124, w: 200, h: 5, text: '第{{page_no}}页' };
  const layout = computeDynamicFooterLayout({ heightMm: 139.7, footerHeightMm: 8 }, table, [settle, page], 54);
  assert.equal(layout.offsets.s, 24);
  assert.equal(layout.offsets.p, undefined);
});
