import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PrintRenderer } from '../src/components/print/PrintRenderer';
import { CspNonceProvider } from '../src/lib/csp-nonce';
import {
  createA4SalesLayout,
  paginatePrintTemplate,
  SAMPLE_PRINT_CONTEXT,
  type PrintRenderContext,
  type PrintTemplateRecord,
} from '../src/lib/print-template';

const modal = readFileSync('src/components/PrintOrderModal.tsx', 'utf8');
const renderer = readFileSync('src/components/print/PrintRenderer.tsx', 'utf8');
const salesList = readFileSync('src/components/modules/SalesOrderListView.tsx', 'utf8');
const salesDetail = readFileSync('src/components/modules/SalesOrderDetailView.tsx', 'utf8');

function a4Template(): PrintTemplateRecord {
  return {
    id: 'test-a4',
    name: 'A4 带图测试模板',
    docType: 'SALES_ORDER',
    isDefault: true,
    paperType: 'A4',
    widthMm: 210,
    heightMm: 297,
    marginTop: 10,
    marginBottom: 10,
    marginLeft: 10,
    marginRight: 10,
    repeatHeader: true,
    repeatFooter: true,
    footerHeightMm: 10,
    layoutJson: {
      ...createA4SalesLayout(),
      elements: createA4SalesLayout().elements.map((element) => element.type === 'table'
        ? {
            ...element,
            columns: [
              { key: 'image', label: '图片', widthMm: 16, visible: true, align: 'center' as const },
              ...(element.columns || []),
            ],
          }
        : element),
    },
  };
}

function testContext(count: number, withImages = false): PrintRenderContext {
  const sample = SAMPLE_PRINT_CONTEXT.items[0];
  return {
    ...SAMPLE_PRINT_CONTEXT,
    items: Array.from({ length: count }, (_, index) => ({
      ...sample,
      lineNo: index + 1,
      productName: `压力商品-${index + 1}`,
      amount: 6,
      qty: 1,
      imageUrl: withImages ? `/api/uploads/synthetic-${index % 5}.png` : '',
    })),
  };
}

test('opening print/share waits for the current order templates and always selects the default', () => {
  assert.match(modal, /const orderId = order\?\.id \?\? null/);
  assert.match(modal, /const templateKey = orderId \? `\$\{docType\}:\$\{orderId\}` : null/);
  assert.match(modal, /setTemplatesForOrderKey\(null\)/);
  assert.match(modal, /const def = list\.find\(\(t\) => t\.isDefault\) \|\| list\[0\]/);
  assert.match(modal, /setSelectedTplId\(def\?\.id \|\| ''\)/);
  assert.match(modal, /const templatesReady = templatesForOrderKey === templateKey/);
  assert.match(modal, /\{templatesReady \? \(/);
  assert.match(modal, /正在加载默认模板/);
  assert.match(modal, /controller\.signal\.aborted/);
  assert.match(salesList, /\{printOrder && \([\s\S]*?<PrintOrderModal\s+key=\{printOrder\.id\}/);
  assert.match(salesDetail, /\{printOpen && \([\s\S]*?<PrintOrderModal\s+key=\{order\.id\}/);
});

test('share mode reuses its visible image preview instead of mounting duplicate export and hardware renderers', () => {
  assert.equal((modal.match(/<PrintRenderer\b/g) || []).length, 2, 'visible preview plus the hardware-only renderer');
  assert.match(modal, /ref=\{isShareMode \? shareImageRef : renderRef\}/);
  assert.match(modal, /\{!isShareMode && \([\s\S]*?<PrintRenderer[\s\S]*?mode="hardware_print"/);
  assert.doesNotMatch(modal, /分享与导出 PDF 专用离屏居中容器/);
});

test('A4 dynamic row measurement keeps image cells but does not create duplicate image requests', () => {
  const context = testContext(3, true);
  const html = renderToStaticMarkup(
    React.createElement(
      CspNonceProvider,
      { nonce: 'abcdefghijklmnopqrstuv' } as React.ComponentProps<typeof CspNonceProvider>,
      React.createElement(PrintRenderer, { template: a4Template(), context, mode: 'image' }),
    ),
  );
  assert.match(html, /data-print-measure="rows"/, 'variable-height A4 templates still measure all rows');
  assert.equal((html.match(/<img\b/g) || []).length, 3, 'the three visible product rows each keep one image; measurement rows have none');
  assert.match(renderer, /renderBodyCells\(row, measureCols, border, rowH, false, 'middle', rowH < 5\)/);
});

test('A4 pagination preserves every one of 1000 order rows exactly once and in order', () => {
  const context = testContext(1000, true);
  const pages = paginatePrintTemplate(a4Template(), context.items);
  const lineNumbers = pages.flatMap((page) => page.items.map((item) => item.lineNo));
  assert.ok(pages.length > 1, 'the long order should span multiple A4 sheets');
  assert.equal(lineNumbers.length, 1000);
  assert.deepEqual(lineNumbers, Array.from({ length: 1000 }, (_, index) => index + 1));
});
