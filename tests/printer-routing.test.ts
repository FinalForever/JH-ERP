import assert from 'node:assert/strict';
import test from 'node:test';
import { inferPaperPrinterCategory, resolvePrinterForTemplate } from '../src/lib/printer-routing';
import type { PrintTemplateRecord } from '../src/lib/print-template';

function template(
  paperType: PrintTemplateRecord['paperType'],
  docType: PrintTemplateRecord['docType'] = 'SALES_ORDER',
  widthMm = 210,
  heightMm = 297
): Pick<PrintTemplateRecord, 'paperType' | 'docType' | 'widthMm' | 'heightMm'> {
  return { paperType, docType, widthMm, heightMm };
}

test('standard paper types route to their corresponding printer profiles', () => {
  assert.equal(inferPaperPrinterCategory(template('A4')), 'A4');
  assert.equal(inferPaperPrinterCategory(template('HALF')), 'NEEDLE');
  assert.equal(inferPaperPrinterCategory(template('FULL')), 'NEEDLE');
  assert.equal(inferPaperPrinterCategory(template('THIRD')), 'NEEDLE');
  assert.equal(inferPaperPrinterCategory(template('RECEIPT_80')), 'RECEIPT');
  assert.equal(inferPaperPrinterCategory(template('CUSTOM', 'PRODUCT_LABEL', 80, 50)), 'LABEL');
});

test('custom paper routes by document type and dimensions without overriding explicit standard paper types', () => {
  assert.equal(inferPaperPrinterCategory(template('CUSTOM', 'SALES_ORDER', 80, 200)), 'RECEIPT');
  assert.equal(inferPaperPrinterCategory(template('CUSTOM', 'SALES_ORDER', 241, 140)), 'NEEDLE');
  assert.equal(inferPaperPrinterCategory(template('CUSTOM', 'SALES_ORDER', 297, 210)), 'A4');
  assert.equal(inferPaperPrinterCategory(template('A4', 'PRODUCT_LABEL', 80, 50)), 'LABEL');
});

test('template-specific configured printer wins, while missing devices use valid fallback then first available', () => {
  const paper = template('HALF');
  const printers = [{ name: 'A4 Printer' }, { name: 'Dot Matrix' }];
  assert.equal(resolvePrinterForTemplate(paper, { NEEDLE: 'Dot Matrix' }, printers, 'A4 Printer'), 'Dot Matrix');
  assert.equal(resolvePrinterForTemplate(paper, { NEEDLE: 'Removed Printer' }, printers, 'A4 Printer'), 'A4 Printer');
  assert.equal(resolvePrinterForTemplate(paper, {}, printers, 'Removed Printer'), 'A4 Printer');
  assert.equal(resolvePrinterForTemplate(paper, {}, [], ''), '');
});
