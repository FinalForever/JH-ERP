import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const po = require('../desktop/print-options.js');
const mainJs = readFileSync(new URL('../desktop/main.js', import.meta.url), 'utf8');
const preload = readFileSync(new URL('../desktop/preload.js', import.meta.url), 'utf8');
const pkg = JSON.parse(readFileSync(new URL('../desktop/package.json', import.meta.url), 'utf8'));
const settingsUi = readFileSync(new URL('../src/components/print/PaperPrinterSettings.tsx', import.meta.url), 'utf8');

test('v2.1.20 Windows 客户端打印：默认黑白、不打印背景、缩放 100%、微米纸张、不传 dpi', () => {
  const o = po.buildWebContentsPrintOptions({ silent: true, deviceName: 'Jolimark FP-630KII', copies: 1, landscape: false, widthMm: 241, heightMm: 139.7 }, undefined);
  assert.equal(o.printBackground, false);
  assert.equal(o.color, false);
  assert.equal(o.scaleFactor, 100);
  assert.equal(o.landscape, false);
  assert.deepEqual(o.margins, { marginType: 'none' });
  assert.deepEqual(o.pageSize, { width: 241000, height: 139700 });
  assert.equal('dpi' in o, false, '默认交给驱动决定精度');
  assert.equal(o.deviceName, 'Jolimark FP-630KII');
});

test('v2.1.28 Windows 三等分针式纸保持精确 241×93.1mm（微米）纸张尺寸', () => {
  const options = po.buildWebContentsPrintOptions({ widthMm: 241, heightMm: 93.1 }, undefined);
  assert.deepEqual(options.pageSize, { width: 241000, height: 93100 });
  assert.equal(options.landscape, false);
  assert.deepEqual(options.margins, { marginType: 'none' });
});

test('v2.1.20 打印模式：彩色 / 360dpi / 180dpi；非法值回落默认、保存时拒绝', () => {
  const color = po.buildWebContentsPrintOptions({ widthMm: 210, heightMm: 297 }, { colorMode: 'color', dpi: 360 });
  assert.equal(color.color, true);
  assert.deepEqual(color.dpi, { horizontal: 360, vertical: 360 });
  assert.deepEqual(po.normalizePrintOptions({ colorMode: 'x', dpi: 999 }), { colorMode: 'mono', dpi: 0, engine: 'native' });
  assert.deepEqual(po.validatePrintOptions({ colorMode: 'mono', dpi: 180 }), { colorMode: 'mono', dpi: 180, engine: 'native' });
  assert.throws(() => po.validatePrintOptions({ dpi: 300 }));
  assert.throws(() => po.validatePrintOptions(null));
});

test('v2.1.20 Chromium 开关：仅透明区域光栅化，XPS 保持关闭；IPC/预加载/打包/设置界面齐全', () => {
  assert.equal(po.PRINT_CHROMIUM_SWITCHES['enable-features'], 'PrintWithReducedRasterization');
  assert.match(po.PRINT_CHROMIUM_SWITCHES['disable-features'], /UseXpsForPrinting/);
  assert.match(mainJs, /app\.commandLine\.appendSwitch\(name, value\)/);
  assert.ok(mainJs.indexOf('appendSwitch') < mainJs.indexOf('app.whenReady'), '开关必须在 app ready 之前设置');
  assert.match(mainJs, /ipcMain\.handle\('get-print-options'/);
  assert.match(mainJs, /ipcMain\.handle\('save-print-options'/);
  assert.match(mainJs, /buildWebContentsPrintOptions\(/);
  assert.doesNotMatch(mainJs, /capturePage/, '打印不得走截图位图');
  assert.match(preload, /getPrintOptions/);
  assert.match(preload, /savePrintOptions/);
  assert.ok(pkg.build.files.includes('print-options.js'));
  assert.match(settingsUi, /data-desktop-print-mode/);
  assert.match(settingsUi, /打印精度/);
});
