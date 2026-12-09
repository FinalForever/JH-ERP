import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { PRINT_LAYOUT_CSS, PRINT_CRISP_CSS, printSheetSizeCss } from '../src/lib/print-layout';

const renderer = readFileSync('src/components/print/PrintRenderer.tsx', 'utf8');
const desktopMain = readFileSync('desktop/main.js', 'utf8');

test('image mode visibly separates white sheets using a light gray root gap', () => {
  assert.match(renderer, /className=\{`inline-flex flex-col gap-4 \$\{isImageMode \? 'bg-slate-200' : 'bg-white'\}`\}/);
  assert.match(renderer, /backgroundColor: '#ffffff'/);
});

test('PDF and print layouts remove image-only background/gaps while preserving exact page dimensions', () => {
  assert.match(PRINT_LAYOUT_CSS, /#erp-print-area\s*\{[^}]*gap:\s*0\s*!important/s);
  assert.match(PRINT_CRISP_CSS, /#erp-print-area \{ background: transparent !important; \}/);
  assert.match(desktopMain, /#erp-print-area \{[^}]*gap: 0 !important;[^}]*background: transparent !important;[^}]*\}/);
  assert.match(printSheetSizeCss(241, 139.7), /width: 241mm !important/);
  assert.match(printSheetSizeCss(241, 139.7), /height: 139\.7mm !important/);
  assert.match(desktopMain, /pageSize:\s*\{\s*width: safeWidth \/ 25\.4,\s*height: safeHeight \/ 25\.4,/);
});
