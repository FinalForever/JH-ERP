import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  PRINT_CRISP_CSS,
  PRINT_FONT_OPTIONS,
  buildBrowserPrintDocument,
  normalizePrintFontKey,
  resolvePrintFontFamily,
} from '../src/lib/print-layout';

const renderer = readFileSync('src/components/print/PrintRenderer.tsx', 'utf8');
const modal = readFileSync('src/components/PrintOrderModal.tsx', 'utf8');
const desktopMain = readFileSync('desktop/main.js', 'utf8');
const pdfRoute = readFileSync('src/app/api/export/pdf/route.ts', 'utf8');
const globals = readFileSync('src/app/globals.css', 'utf8');

test('v2.1.19 针式清晰打印 CSS：纯黑、无透明 / 滤镜 / 变换 / 阴影 / 背景', () => {
  for (const rule of [
    'color: #000 !important',
    'opacity: 1 !important',
    'filter: none !important',
    'transform: none !important',
    'box-shadow: none !important',
    'text-shadow: none !important',
    'border-color: #000 !important',
    'background-color: transparent !important',
    'background-image: none !important',
    'print-color-adjust: economy !important',
  ]) {
    assert.ok(PRINT_CRISP_CSS.includes(rule), `缺少 ${rule}`);
  }
  // 用 #erp-print-area 前缀，才能盖过快照里逐元素 class 的 !important
  assert.match(PRINT_CRISP_CSS, /#erp-print-area, #erp-print-area \*/);
  assert.doesNotMatch(PRINT_CRISP_CSS, /rgba\(|opacity:\s*0\.|scale\(/);
});

test('v2.1.19 浏览器打印文档：清晰 CSS 位于快照样式之后，不强制打印背景', () => {
  const doc = buildBrowserPrintDocument({ styleCss: '.jh-pdf-0{color:rgb(51, 65, 85)!important}', html: '<div id="erp-print-area"></div>', widthMm: 241, heightMm: 139.7 });
  assert.ok(doc.indexOf('.jh-pdf-0') < doc.indexOf('color: #000 !important'));
  assert.doesNotMatch(doc, /print-color-adjust:\s*exact/);
  assert.match(doc, /width: 241mm !important/);
  assert.match(doc, /height: 139\.7mm !important/);
  assert.match(modal, /buildBrowserPrintDocument\(/);
  assert.doesNotMatch(modal, /print-color-adjust:\s*exact/);
});

test('v2.1.19 打印渲染器：无半透明表头底色、无印章透明度、线条与边框纯黑', () => {
  assert.doesNotMatch(renderer, /rgba\(248, 250, 252/);
  assert.doesNotMatch(renderer, /opacity: el\.imageUrl === '\{\{shop_stamp\}\}' \? 0\.85/);
  assert.doesNotMatch(renderer, /#111827/);
  assert.doesNotMatch(renderer, /'1px solid #111'/);
  assert.match(renderer, /fontFamilyOverride \|\| resolveTemplateFontFamily\(el\.fontFamily\)/);
  assert.match(renderer, /fontWeight: el\.bold \|\| boldOverride \? 700 : 400/);
});

test('v2.1.19 Windows 客户端与服务器 PDF 同样使用清晰输出', () => {
  assert.match(desktopMain, /const PRINT_CRISP_CSS = `/);
  assert.match(desktopMain, /\$\{printSheetSizeCss\(safeWidth, safeHeight\)\}\n    \$\{PRINT_CRISP_CSS\}/);
  // v2.1.20：print 选项集中到 desktop/print-options.js（printBackground:false 由 buildWebContentsPrintOptions 保证）
  assert.match(desktopMain, /buildWebContentsPrintOptions\(/);
  assert.match(pdfRoute, /\$\{PRINT_CRISP_CSS\}/);
  assert.match(globals, /@media print[\s\S]*#erp-print-area \*:not\(img\)[\s\S]*background-color: transparent !important/);
});

test('v2.1.19 打印字体 / 加粗设置', () => {
  assert.deepEqual(PRINT_FONT_OPTIONS.map((o) => o.key), ['bundled', 'template', 'simsun', 'simhei', 'yahei']);
  assert.equal(resolvePrintFontFamily('template'), null);
  assert.match(resolvePrintFontFamily('simsun') || '', /^"SimSun", "宋体"/);
  assert.match(resolvePrintFontFamily('simhei') || '', /^"SimHei", "黑体"/);
  assert.match(resolvePrintFontFamily('yahei') || '', /^"Microsoft YaHei"/);
  assert.equal(normalizePrintFontKey('bogus'), 'bundled'); // v2.1.21 起默认内置字体
  assert.match(modal, /data-print-font-select/);
  assert.match(modal, /data-print-bold-toggle/);
  assert.match(modal, /fontFamilyOverride=\{printFontFamily\}/);
});
