import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { PRINT_LAYOUT_CSS, PRINT_CRISP_CSS, printSheetSizeCss } from '../src/lib/print-layout';

const renderer = readFileSync('src/components/print/PrintRenderer.tsx', 'utf8');
const desktopMain = readFileSync('desktop/main.js', 'utf8');
const shareImage = readFileSync('src/lib/share-image.ts', 'utf8');
const mobileDocuments = readFileSync('mobile/app/src/lib/documents.ts', 'utf8');
const mobileActions = readFileSync('mobile/app/src/components/DocumentActions.tsx', 'utf8');

test('image preview separates pages subtly while PNG exports add a faint dashed divider only on a clone', () => {
  assert.match(renderer, /className=\{`inline-flex flex-col \$\{isImageMode \? 'gap-1\.5 bg-slate-200' : 'gap-4 bg-white'\}`\}/);
  assert.match(renderer, /backgroundColor: '#ffffff'/);
  assert.match(shareImage, /clone\.style\.gap = '0'/);
  assert.match(shareImage, /divider\.dataset\.imageExportPageDivider = 'true'/);
  assert.match(shareImage, /borderTop: '1px dashed #d1d5db'/);
  assert.match(shareImage, /const captureHost = document\.createElement\('div'\)/);
  assert.match(shareImage, /captureHost\.style/);
  assert.match(shareImage, /captureHost\.appendChild\(clone\)/);
  assert.doesNotMatch(shareImage, /clone\.style\.left = '-100000px'/);
  assert.match(shareImage, /captureHost\.remove\(\)/);
  assert.match(shareImage, /renderElementToImageExportFile\([\s\S]*?planPngExport\(pageCount\)/);
  assert.match(shareImage, /renderMultiPagePngBlob\(element, sheets, range\.startPage - 1, range\.endPage\)/);
  assert.match(shareImage, /renderElementToHdPngPreview/);
  assert.match(shareImage, /return await encodePngSegments\(segments\)/);
  assert.match(shareImage, /renderWithExportPageDividers\(element, \(node\) => toBlob\(node, HD_PNG_OPTIONS\)\)/);
  assert.match(mobileDocuments, /renderDocumentImage\(element: HTMLElement\)[\s\S]*?renderElementToHdPngPreview\(element\)/);
  assert.match(mobileDocuments, /renderDocumentExportImage\(element: HTMLElement, filename: string\)[\s\S]*?renderElementToImageExportFile\(element, filename\)/);
  assert.match(mobileActions, /shareDocumentImage\(element, `\$\{baseName\}\.png`\)/);
});

test('PDF and print layouts remove image-only background/gaps while preserving exact page dimensions', () => {
  assert.match(PRINT_LAYOUT_CSS, /#erp-print-area\s*\{[^}]*gap:\s*0\s*!important/s);
  assert.match(PRINT_CRISP_CSS, /#erp-print-area \{ background: transparent !important; \}/);
  assert.match(desktopMain, /#erp-print-area \{[^}]*gap: 0 !important;[^}]*background: transparent !important;[^}]*\}/);
  assert.match(printSheetSizeCss(241, 139.7), /width: 241mm !important/);
  assert.match(printSheetSizeCss(241, 139.7), /height: 139\.7mm !important/);
  assert.match(desktopMain, /pageSize:\s*\{\s*width: safeWidth \/ 25\.4,\s*height: safeHeight \/ 25\.4,/);
});
