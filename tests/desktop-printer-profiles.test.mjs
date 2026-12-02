import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { emptyPrinterMappings, normalizePrinterMappings, validatePrinterMappings } = require('../desktop/printer-profiles.js');

const available = ['Brother A4', 'Jolimark FP-630KII Pro', 'Receipt Printer', 'Label Printer'];

test('printer mappings have four stable keys and normalize old or malformed stored values safely', () => {
  assert.deepEqual(emptyPrinterMappings(), { A4: '', NEEDLE: '', RECEIPT: '', LABEL: '' });
  assert.deepEqual(normalizePrinterMappings({ A4: 'Brother A4', CUSTOM: 'ignored', LABEL: 42 }), {
    A4: 'Brother A4', NEEDLE: '', RECEIPT: '', LABEL: '',
  });
});

test('saving validates printer names against enumerated local printers and trims whitespace', () => {
  assert.deepEqual(validatePrinterMappings({ A4: ' Brother A4 ', NEEDLE: 'Jolimark FP-630KII Pro' }, available), {
    A4: 'Brother A4', NEEDLE: 'Jolimark FP-630KII Pro', RECEIPT: '', LABEL: '',
  });
  assert.throws(() => validatePrinterMappings({ A4: 'Uninstalled Printer' }, available), /不在当前系统打印机列表/);
  assert.throws(() => validatePrinterMappings({ OTHER: 'Brother A4' }, available), /打印机类型无效/);
  assert.throws(() => validatePrinterMappings({ A4: 'x'.repeat(257) }, available), /打印机名称无效/);
});
