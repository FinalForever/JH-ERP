import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import {
  PRINT_BUNDLED_FONT_FAMILY,
  PRINT_BUNDLED_FONT_STACK,
  PRINT_BUNDLED_FONT_URL,
  PRINT_CRISP_CSS,
  PRINT_FONT_OPTIONS,
  PRINT_STROKE_CSS,
  PRINT_STROKE_OPTIONS,
  buildBrowserPrintDocument,
  normalizePrintFontKey,
  normalizePrintStrokeKey,
  printBundledFontFaceCss,
  resolvePrintFontFamily,
  resolveTemplateFontFamily,
} from '../src/lib/print-layout';

const require = createRequire(import.meta.url);
const desktopPo = require('../desktop/print-options.js');
const renderer = readFileSync('src/components/print/PrintRenderer.tsx', 'utf8');
const modal = readFileSync('src/components/PrintOrderModal.tsx', 'utf8');
const desktopMain = readFileSync('desktop/main.js', 'utf8');
const desktopPkg = JSON.parse(readFileSync('desktop/package.json', 'utf8'));
const pdfRoute = readFileSync('src/app/api/export/pdf/route.ts', 'utf8');
const globals = readFileSync('src/app/globals.css', 'utf8');
const proxy = readFileSync('src/proxy.ts', 'utf8');
const editor = readFileSync('src/components/print/PrintTemplateEditor.tsx', 'utf8');

const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');

test('v2.1.21 内置打印字体文件：woff2、OFL 许可、服务器与 Windows 客户端两份一致', () => {
  const buf = readFileSync('public/fonts/jh-print-sans.woff2');
  assert.equal(buf.subarray(0, 4).toString('latin1'), 'wOF2');
  const size = statSync('public/fonts/jh-print-sans.woff2').size;
  assert.ok(size > 2_000_000 && size < 5_000_000, `字体大小异常 ${size}`);
  assert.equal(sha('public/fonts/jh-print-sans.woff2'), sha('desktop/fonts/jh-print-sans.woff2'));
  for (const p of ['public/fonts/OFL.txt', 'desktop/fonts/OFL.txt']) assert.match(readFileSync(p, 'utf8'), /SIL Open Font License/);
  assert.ok(desktopPkg.build.files.includes('fonts/**'), 'Windows 安装包要带上 fonts/');
});

test('v2.1.21 默认打印字体 = 内置字体，模板/宋体仍可选且宋体有提示', () => {
  assert.equal(PRINT_FONT_OPTIONS[0].key, 'bundled');
  assert.match(PRINT_FONT_OPTIONS[0].label, /内置清晰字体/);
  assert.equal(normalizePrintFontKey(null), 'bundled');
  assert.equal(normalizePrintFontKey('template'), 'template');
  assert.equal(resolvePrintFontFamily('bundled'), PRINT_BUNDLED_FONT_STACK);
  assert.ok(PRINT_BUNDLED_FONT_STACK.startsWith(`"${PRINT_BUNDLED_FONT_FAMILY}"`));
  assert.match(PRINT_FONT_OPTIONS.find((o) => o.key === 'simsun')!.label, /缺点/);
  assert.match(modal, /data-print-font-warning/);
  assert.equal(resolveTemplateFontFamily('JHPrint Sans SC'), PRINT_BUNDLED_FONT_STACK);
  assert.equal(resolveTemplateFontFamily('SimSun'), 'SimSun');
  assert.match(editor, /<option value="JHPrint Sans SC">内置清晰字体/);
});

test('v2.1.21 打印渲染器：所有文字元素/表格都经过字体覆盖，内置字体时整页同一字体', () => {
  assert.match(renderer, /fontFamilyOverride \|\| resolveTemplateFontFamily\(el\.fontFamily\)/);
  assert.match(renderer, /fontFamilyOverride \|\| resolveTemplateFontFamily\(tableEl\.fontFamily\)/);
  assert.match(renderer, /fontFamilyOverride \|\| resolveTemplateFontFamily\(masterTableEl\.fontFamily\)/);
  assert.match(renderer, /data-print-stroke=\{/);
  // 表头单元格 / 合计行没有单独设置 font-family（继承表格字体）
  assert.doesNotMatch(renderer, /as="th"[\s\S]{0,400}fontFamily/);
});

test('v2.1.21 每条打印路径都带 @font-face 并等待字体', () => {
  const doc = buildBrowserPrintDocument({ styleCss: '', html: '<div id="erp-print-area"></div>', widthMm: 241, heightMm: 139.7, fontUrl: 'https://erp.example/fonts/jh-print-sans.woff2' });
  assert.match(doc, /@font-face \{ font-family: "JHPrint Sans SC"; src: url\("https:\/\/erp\.example\/fonts\/jh-print-sans\.woff2"\)/);
  assert.match(doc, /html, body \{[^}]*font-family: "JHPrint Sans SC"/);
  assert.ok(doc.indexOf('@font-face') < doc.indexOf('#erp-print-area, #erp-print-area *'));
  assert.match(printBundledFontFaceCss(), new RegExp(PRINT_BUNDLED_FONT_URL.replace(/\//g, '\\/')));
  assert.match(printBundledFontFaceCss(), /font-weight: 400;/);
  // 网页（浏览器 iframe）
  assert.match(globals, /@font-face \{\s*font-family: "JHPrint Sans SC";\s*src: url\("\/fonts\/jh-print-sans\.woff2"\)/);
  assert.match(modal, /await waitForPrintFonts\(document\);\s*\}\s*await waitForPrintRenderReady\(printNode\);\s*const exportSnapshot/);
  assert.match(modal, /await waitForPrintFonts\(doc\);[\s\S]{0,200}iframe\.contentWindow\?\.print\(\)/);
  // Windows 客户端
  assert.match(desktopMain, /\$\{bundledFontFaceCss\(fs, BUNDLED_FONT_PATH\)\}/);
  assert.equal((desktopMain.match(/bundledFontFaceCss\(fs, BUNDLED_FONT_PATH\)/g) || []).length, 2, 'print-html（按需）与 export-pdf 都要支持内联字体');
  assert.match(desktopMain, /executeJavaScript\(WAIT_FONTS_SCRIPT/);
  assert.doesNotMatch(desktopMain, /loadURL\(`data:text\/html/);
  assert.match(desktopPo.WAIT_FONTS_SCRIPT, /document\.fonts\.ready/);
  assert.match(desktopPo.WAIT_FONTS_SCRIPT, /document\.fonts\.load\('16px "JHPrint Sans SC"'/);
  const faceCss = desktopPo.bundledFontFaceCss(require('node:fs'), 'desktop/fonts/jh-print-sans.woff2');
  assert.match(faceCss, /^@font-face \{ font-family: "JHPrint Sans SC"; src: url\("data:font\/woff2;base64,d09GMg/);
  // 服务器 PDF
  assert.match(pdfRoute, /awaitWithAbort\(getBundledFontFaceCss\(\), signal\);\s*throwIfAborted\(signal\);/);
  assert.match(pdfRoute, /\$\{bundledFontFaceCss\}/);
  assert.match(pdfRoute, /font-family: \$\{PRINT_BUNDLED_FONT_STACK\}/);
  assert.match(pdfRoute, /--virtual-time-budget=/);
  // 字体路径不需要登录（打印窗口/首次加载都能取到），并长缓存
  assert.match(proxy, /'\/fonts'\]/);
  assert.match(proxy, /pathname\.startsWith\('\/fonts\/'\)[\s\S]{0,200}max-age=2592000/);
});

test('v2.1.21 笔画补强：默认关闭，可选档位网页与客户端一致', () => {
  assert.equal(normalizePrintStrokeKey(undefined), 'off');
  assert.deepEqual(PRINT_STROKE_OPTIONS.map((o) => o.key), ['off', 'light', 'medium', 'strong']);
  assert.ok(PRINT_CRISP_CSS.includes(PRINT_STROKE_CSS));
  assert.match(PRINT_STROKE_CSS, /#erp-print-area\[data-print-stroke="light"\] \* \{ -webkit-text-stroke: 0\.1pt #000 !important; \}/);
  assert.equal(desktopPo.PRINT_STROKE_CSS, PRINT_STROKE_CSS);
  assert.match(desktopMain, /\$\{PRINT_STROKE_CSS\}/);
  assert.match(modal, /data-print-stroke-select/);
  assert.match(modal, /printFont,\n\s*\}\);/);
});
