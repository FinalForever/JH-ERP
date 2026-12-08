import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  EXACT_PIN_FEED_HEIGHTS_MM,
  exactPaperHeightMm,
  getBuiltinThirdTemplates,
  type PrintDocType,
  type PrintElement,
} from '../src/lib/print-template';
import { pdfPageCss, printSheetSizeCss } from '../src/lib/print-layout';

const DOC_TYPES: PrintDocType[] = [
  'SALES_ORDER',
  'QUOTE',
  'PURCHASE_ORDER',
  'RECEIPT',
  'CUSTOMER_STATEMENT',
  'PRODUCT_LABEL',
];

test('v2.1.28 为所有现有单据类型各提供一份非默认三等分模板', () => {
  const templates = getBuiltinThirdTemplates();
  assert.equal(templates.length, DOC_TYPES.length);
  assert.deepEqual(templates.map((template) => template.docType).sort(), [...DOC_TYPES].sort());
  assert.equal(new Set(templates.map((template) => template.docType)).size, DOC_TYPES.length);

  for (const template of templates) {
    assert.equal(template.paperType, 'THIRD');
    assert.equal(template.widthMm, 241);
    assert.equal(template.heightMm, 93.1);
    assert.equal(template.isDefault, false, `${template.docType} 不应抢占用户默认模板`);
    assert.ok(template.name.includes('三等分'));
    const elements = (template.layoutJson as { elements: PrintElement[] }).elements;
    const bottom = Math.max(...elements.map((element) => element.y + element.h));
    assert.ok(bottom <= template.heightMm, `${template.docType} 的布局必须落在三等分纸高内，bottom=${bottom}`);
    for (const element of elements) {
      assert.ok(element.x >= 0 && element.x + element.w <= template.widthMm, `${template.docType}/${element.id} 横向超出纸张`);
    }
  }
});

test('三等分连续纸精确高度 93.1mm 从模板归一化到浏览器、PDF 页面样式', () => {
  assert.equal(EXACT_PIN_FEED_HEIGHTS_MM.THIRD, 93.1);
  assert.equal(exactPaperHeightMm('THIRD', 93), 93.1, '旧模板 93mm 取整值应归一化到已校准纸高');
  assert.equal(exactPaperHeightMm('THIRD', 93.1), 93.1);
  assert.match(printSheetSizeCss(241, 93.1), /height: 93\.1mm !important;/);
  assert.match(printSheetSizeCss(241, 93.1), /min-height: 93\.1mm !important;/);
  assert.equal(pdfPageCss(241, 93.1), '@page { size: 241mm 93.1mm; margin: 0; }');
});

test('新建空白账套和既有租户均可获得三等分模板，已有模板不会被覆盖', () => {
  const route = readFileSync('src/app/api/print-templates/route.ts', 'utf8');
  const seed = readFileSync('prisma/seed.ts', 'utf8');
  assert.match(route, /presentThirdTypes/);
  assert.match(route, /getBuiltinThirdTemplates\(\)\.filter\(\(t\) => !presentThirdTypes\.has/);
  assert.match(route, /templatesToCreate\.length > 0/);
  assert.match(seed, /getBuiltinThirdTemplates\(\)/);
  assert.match(seed, /if \(\(await prisma\.printTemplate\.count\(\)\) === 0\)/);
});
