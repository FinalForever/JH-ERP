import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { buildBrowserPrintDocument } from '../src/lib/print-layout';
import { nativeFaceFromCss, resolveNativeFontFace } from '../src/lib/print-native-layout';

const require = createRequire(import.meta.url);
const desktopPo = require('../desktop/print-options.js');
const nativePrint = require('../desktop/native-print.js');
const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

test('v2.2.66 #1: JhGdiPrint writes DEVMODEW custom paper via DocumentPropertiesW, honors landscape & showDialog, and reports paperMismatch', () => {
  const cs = read('desktop/native/JhGdiPrint.cs');
  assert.match(cs, /DocumentPropertiesW\(/);
  assert.match(cs, /ApplyCustomPaperToDevMode\(/);
  assert.match(cs, /DMPAPER_USER = 256/);
  assert.match(cs, /pg\.Landscape = landscape;/);
  assert.match(cs, /new PrintDialog\(\)/);
  assert.match(cs, /paperMismatch/);
  assert.match(cs, /AddFormW\(/);
  assert.match(cs, /InstalledFontCollection/);
  assert.doesNotMatch(cs, /DrawString|TextRenderer|\$"|\?\./, 'must preserve C# 5 syntax');

  const job = nativePrint.buildNativeJob({
    layout: { version: 1, widthMm: 241, heightMm: 139.7, pages: [] },
    deviceName: 'Jolimark',
    copies: 2,
    widthMm: 241,
    heightMm: 139.7,
    landscape: true,
    showDialog: true,
  });
  assert.equal(job.action, 'print');
  assert.equal(job.landscape, true);
  assert.equal(job.showDialog, true);
});

test('v2.2.66 #2: Electron print-html and buildBrowserPrintDocument inject 3MB bundled font only on demand', () => {
  assert.equal(desktopPo.shouldInjectBundledFont('bundled', ''), true);
  assert.equal(desktopPo.shouldInjectBundledFont('simsun', ''), false);
  assert.equal(desktopPo.shouldInjectBundledFont('simhei', ''), false);
  assert.equal(desktopPo.shouldInjectBundledFont('template', '<div>plain</div>'), false);
  assert.equal(desktopPo.shouldInjectBundledFont('template', '<div style="font-family:JHPrint Sans SC">x</div>'), true);

  const mainJs = read('desktop/main.js');
  assert.match(mainJs, /const normalizedPrintFont = \(printFont === 'simsun' \|\| printFont === 'simhei' \|\| printFont === 'yahei' \|\| printFont === 'template' \|\| printFont === 'bundled'\) \? printFont : 'bundled';/);
  assert.match(mainJs, /const useBundledFont = shouldInjectBundledFont\(normalizedPrintFont, safeStyleCss\);/);
  assert.match(mainJs, /ipcMain\.handle\('get-system-fonts'/);
  assert.match(mainJs, /ipcMain\.handle\('register-paper-forms'/);

  const sysDoc = buildBrowserPrintDocument({ styleCss: '', html: '<div>ok</div>', widthMm: 210, heightMm: 297, printFont: 'simsun' });
  assert.doesNotMatch(sysDoc, /@font-face/);
  assert.match(sysDoc, /@page \{ size: 210mm 297mm; margin: 0; \}/);

  const wideDoc = buildBrowserPrintDocument({ styleCss: '', html: '<div>ok</div>', widthMm: 241, heightMm: 139.7, printFont: 'bundled' });
  assert.match(wideDoc, /@font-face/);
  assert.match(wideDoc, /@page \{ margin: 0; \}/);
});

test('v2.2.66 #3: nativeFaceFromCss allows custom Windows / dot-matrix fonts while keeping JHPrint Sans SC mapped to SimSun', () => {
  assert.equal(nativeFaceFromCss('Consolas, monospace'), 'Consolas');
  assert.equal(nativeFaceFromCss('Draft 10cpi'), 'Draft 10cpi');
  assert.equal(nativeFaceFromCss('方正书宋简体'), '方正书宋简体');
  assert.equal(nativeFaceFromCss('JHPrint Sans SC'), null);
  assert.equal(resolveNativeFontFace('bundled', 'JHPrint Sans SC'), 'SimSun');
  assert.equal(nativeFaceFromCss('Bad"Font;Drop'), null);
});

test('v2.2.66 #4: PrintOrderModal, TemplateEditor, PaperPrinterSettings & Finance/Reconciliation modals wire up Plan B controls', () => {
  const modal = read('src/components/PrintOrderModal.tsx');
  assert.match(modal, /data-print-system-dialog/);
  assert.match(modal, /showDialog:\s*useSystemDialog/);
  assert.match(modal, /silent:\s*useSystemDialog \? false : Boolean\(selectedPrinter\)/);
  assert.match(modal, /data-browser-pdf-print/);
  assert.match(modal, /data-native-font-hint/);

  const editor = read('src/components/print/PrintTemplateEditor.tsx');
  assert.match(editor, /getSystemFonts/);
  assert.match(editor, /本机系统字体/);

  const settings = read('src/components/print/PaperPrinterSettings.tsx');
  assert.match(settings, /data-register-paper-forms/);
  assert.match(settings, /registerPaperForms/);

  for (const rel of [
    'src/components/modules/FinanceOrderPrintModal.tsx',
    'src/components/modules/ReconciliationView.tsx',
    'src/components/modules/CustomersView.tsx',
  ]) {
    assert.match(read(rel), /desktopBridge\?\.isDesktop && desktopBridge\.printHtml/, `${rel} should route desktop printing via desktopBridge.printHtml`);
  }
});

test('v2.2.66 fix3: desktop printHtml inlines upload images, ReconciliationView avoids double rotation, and date/reservation guards exist', () => {
  const modal = read('src/components/PrintOrderModal.tsx');
  assert.match(modal, /const htmlSnapshot = await inlineSameOriginUploadImages\(exportSnapshot, window\.location\.origin\);/);
  assert.match(modal, /if \(useSystemDialog && res\.timedOut\)/);

  const finModal = read('src/components/modules/FinanceOrderPrintModal.tsx');
  assert.match(finModal, /inlineSameOriginUploadImages\(snapshot, window\.location\.origin\)/);
  assert.match(finModal, /printerMappings\?\.A4/);

  const recon = read('src/components/modules/ReconciliationView.tsx');
  assert.match(recon, /inlineSameOriginUploadImages\(snapshot, window\.location\.origin\)/);
  assert.match(recon, /widthMm:\s*210,\s*heightMm:\s*297,\s*landscape:\s*true/);
  assert.match(recon, /printerMappings\?\.A4/);

  const cust = read('src/components/modules/CustomersView.tsx');
  assert.match(cust, /inlineSameOriginUploadImages\(snapshot, window\.location\.origin\)/);
  assert.match(cust, /printerMappings\?\.A4/);

  const stmt = read('src/app/api/customers/[id]/statement/route.ts');
  assert.match(stmt, /startDateValue && endDateValue && startDateValue > endDateValue/);

  const audit = read('src/app/api/audit-logs/route.ts');
  assert.match(audit, /startDate && endDate && startDate > endDate/);

  const jobs = read('src/lib/import-jobs.ts');
  assert.match(jobs, /export function acquireImportReservation/);

  const cs = read('desktop/native/JhGdiPrint.cs');
  assert.match(cs, /OpenPrinterW\(null, out hPrinter/);
  assert.match(cs, /SERVER_ACCESS_ADMINISTER/);
  assert.match(cs, /PRINTER_DEFAULTS/);
  assert.match(cs, /ps\.DefaultPageSettings\.Color = color;/);
  assert.match(cs, /!ff\.Name\.StartsWith\("@"\)/);
  assert.match(cs, /dlg\.ShowDialog\(owner\)/);
});

test('v2.2.66 fix4: report printHtml sets margins/fitToPageWidth, native UAC cancel returns cancelled, and trusted showDialog skips queue lock', () => {
  const poDefault = desktopPo.buildWebContentsPrintOptions({ widthMm: 241, heightMm: 139.7 }, undefined);
  assert.deepEqual(poDefault.margins, { marginType: 'none' });
  const poReport = desktopPo.buildWebContentsPrintOptions({ widthMm: 210, heightMm: 297, pageMarginMm: 8 }, undefined);
  assert.deepEqual(poReport.margins, { marginType: 'default' });

  const mainJs = read('desktop/main.js');
  assert.match(mainJs, /pageMarginMm = 0/);
  assert.match(mainJs, /fitToPageWidth = false/);
  assert.match(mainJs, /@page \{ margin: \$\{cssMm\(safePageMargin\)\}; \}/);
  assert.match(mainJs, /elevated && elevated\.error === 'cancelled'/);

  for (const [rel, margin] of [
    ['src/components/modules/ReconciliationView.tsx', 8],
    ['src/components/modules/CustomersView.tsx', 8],
    ['src/components/modules/FinanceOrderPrintModal.tsx', 5],
  ] as const) {
    const src = read(rel);
    assert.match(src, new RegExp(`pageMarginMm:\\s*${margin}`), `${rel} should pass pageMarginMm: ${margin}`);
    assert.match(src, /fitToPageWidth:\s*true/, `${rel} should pass fitToPageWidth: true`);
  }

  const nativeJs = read('desktop/native-print.js');
  assert.match(nativeJs, /function hasTrustedNativeCache\(/);
  assert.match(nativeJs, /function spawnElevatedRegisterForms[\s\S]*?if \(code === 1223\) return done\(\{ ok: false, error: 'cancelled' \}\);/);

  const ciPs1 = read('desktop/native/ci-print-test.ps1');
  assert.doesNotMatch(ciPs1, /[^\x00-\x7f]/, 'ci-print-test.ps1 must stay ASCII-only');
  assert.match(ciPs1, /"action":"registerForms"/);
});

test('v2.2.66 fix6: fitWidthCss overrides .jh-pdf-N specificity, browser report fallback shares helper, excel guards >2000 ids & full-export caps, and get-system-fonts supports refresh', () => {
  const mainJs = read('desktop/main.js');
  assert.match(mainJs, /html body \[class\*="jh-pdf-"\]/);
  assert.match(mainJs, /fitToPageWidth && landscape \? '@page \{ size: landscape; \}' : ''/);
  assert.match(mainJs, /!payload\?\.refresh && Array\.isArray\(cachedSystemFonts\)/);

  const preloadJs = read('desktop/preload.js');
  assert.match(preloadJs, /getSystemFonts:\s*\(opts\)\s*=>\s*ipcRenderer\.invoke\('get-system-fonts',\s*opts\)/);

  const printLayout = read('src/lib/print-layout.ts');
  assert.match(printLayout, /export const REPORT_FIT_WIDTH_CSS/);
  assert.match(printLayout, /export function buildReportBrowserPrintHtml/);

  for (const rel of [
    'src/components/modules/ReconciliationView.tsx',
    'src/components/modules/CustomersView.tsx',
    'src/components/modules/FinanceOrderPrintModal.tsx',
  ]) {
    assert.match(read(rel), /buildReportBrowserPrintHtml\(/, `${rel} should use buildReportBrowserPrintHtml`);
  }

  const excelRoute = read('src/app/api/export/excel/route.ts');
  assert.equal((excelRoute.match(/\.slice\(0,\s*2000\)/g) || []).length, 0, 'export/excel must reject >2000 ids instead of silently slicing');
  assert.equal((excelRoute.match(/单次最多勾选 2000 条导出/g) || []).length, 3, 'all 3 export types should reject >2000 ids');
  assert.match(excelRoute, /SALES_EXPORT_MAX_ORDERS = 10000/);
  assert.match(excelRoute, /PRODUCTS_EXPORT_MAX_ROWS = 30000/);
  assert.match(excelRoute, /CUSTOMERS_EXPORT_MAX_ROWS = 30000/);
});

test('v2.2.68: PrintTemplateEditor wires system-font refresh button, lowStockOnly excel export enforces 30000 cap with 400, and docker-entrypoint guards recursive chown', () => {
  const editor = read('src/components/print/PrintTemplateEditor.tsx');
  assert.match(editor, /bridge\.getSystemFonts\(\{\s*refresh:\s*true\s*\}\)/);
  assert.match(editor, /刷新本机字体列表/);

  const excelRoute = read('src/app/api/export/excel/route.ts');
  assert.match(excelRoute, /LIMIT 30001/);
  assert.match(excelRoute, /if \(lowIds\.length > PRODUCTS_EXPORT_MAX_ROWS\)/);

  const entrypoint = read('docker-entrypoint.sh');
  assert.match(entrypoint, /ERP_FORCE_CHOWN/);
  assert.match(entrypoint, /stat -c '%u:%g' "\$UPLOAD_PATH"/);
  assert.match(entrypoint, /chown -R nextjs:nodejs "\$UPLOAD_PATH"/);
  assert.match(entrypoint, /chown -R nextjs:nodejs "\$TENANT_BACKUP_PATH"/);

  const handoff = read('AI-AGENT-HANDOFF.md');
  const currentVersion = JSON.parse(read('mobile/package.json')).version as string;
  const escapedVersion = currentVersion.replace(/\./g, '\\.');
  assert.doesNotMatch(handoff, /当前 `v2\.2\.\d+` Build 1（`ios-v2\.2\.66-1`）/);
  assert.match(handoff, new RegExp(`当前 \`v${escapedVersion}\` Build 1（\`ios-v${escapedVersion}-1\`）`));
});

test('v2.2.69: report fitWidthCss prevents footer overlap & mid-digit wrap, and sales list bulk menu includes BatchPrintOrdersModal', () => {
  for (const rel of ['desktop/main.js', 'src/lib/print-layout.ts']) {
    const src = read(rel);
    assert.match(src, /height:\s*auto !important;\s*max-height:\s*none !important;\s*min-height:\s*0 !important;/, `${rel} must reset baked container/table heights`);
    assert.match(src, /td\.font-mono\[class\*="jh-pdf-"\][\s\S]*?white-space:\s*nowrap !important/, `${rel} must keep numeric/date cells from breaking mid-digit`);
  }
  const salesList = read('src/components/modules/SalesOrderListView.tsx');
  assert.match(salesList, /hasBatchAction = canExportSales \|\| canPrintSales \|\| canInvoiceSales \|\| canVoidSales/);
  assert.match(salesList, /批量打印单据/);
  assert.match(salesList, /<BatchPrintOrdersModal/);

  const batchModal = read('src/components/BatchPrintOrdersModal.tsx');
  assert.match(batchModal, /buildSalesOrderPrintContext/);
  assert.match(batchModal, /desktopBridge\.printNative/);
  assert.match(batchModal, /desktopBridge\.printHtml/);
  assert.match(batchModal, /printStatus:\s*'PRINTED'/);
  assert.doesNotMatch(batchModal, /d\.templates/, 'must read d.items from /api/print-templates');
  assert.match(batchModal, /Array\.isArray\(d\.items\)/);
  assert.match(batchModal, /data\?\.order\?\.id/);
  assert.match(batchModal, /initialOrdersRef\.current = initialOrders/);
  assert.match(batchModal, /templatesReady/);
  assert.match(batchModal, /querySelectorAll<HTMLElement>\('#erp-print-area'\)/);
  assert.match(batchModal, /wrapper\?\.querySelector<HTMLElement>\('#erp-print-area'\)/);
  assert.match(batchModal, /<div ref=\{batchContainerRef\} className="jh-batch-root">/);
  assert.match(batchModal, /html body \.jh-batch-root \{ position: static !important;/);
  assert.match(batchModal, /const inlinedSnapshot = await inlineSameOriginUploadImages\(snapshot, window\.location\.origin\);[\s\S]*?await requestPdfExport\(/);
});
