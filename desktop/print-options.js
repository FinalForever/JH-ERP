'use strict';

/**
 * v2.1.20 Windows 客户端打印模式（针式打印掉点专项）。
 *
 * Electron webContents.print 在 Windows 上走 Chromium 的 GDI 路径：页面 → PDF → PDFium 转 EMF → 打印驱动。
 *  - 文字以矢量字形（GDI 路径）进入 EMF；只要页面没有透明度，就不会被拍平成位图。
 *  - Chromium 默认「完整光栅化」：页面任何地方有透明度时整页转为位图，针式驱动随后半色调抖动 → 掉点、像草稿。
 *    启动开关 --enable-features=PrintWithReducedRasterization（= Chrome 企业策略 PrintRasterizationMode=Fast）
 *    让 PDFium 只光栅化真正含透明度的区域，其余保持矢量。
 *  - XPS 打印（UseXpsForPrinting / UseXpsForPrintingFromPdf）默认关闭，这里显式保持关闭，始终走 GDI/EMF。
 *  - color:false 让驱动 DEVMODE 用黑白模式：纯黑文字仍为实心黑，驱动不会对“彩色黑”做灰度/抖动处理。
 *  - dpi 默认交给驱动；可在 设置 → 打印机 选 180 / 360 dpi，请求驱动用对应精度（部分针式驱动 360 = 高质量/信函质量）。
 */
const PRINT_COLOR_MODES = ['mono', 'color'];
const PRINT_DPI_OPTIONS = [0, 180, 360];
const DEFAULT_PRINT_OPTIONS = Object.freeze({ colorMode: 'mono', dpi: 0 });

/** 启动时追加的 Chromium 开关（必须在 app ready 之前设置）。 */
const PRINT_CHROMIUM_SWITCHES = Object.freeze({
  'enable-features': 'PrintWithReducedRasterization',
  'disable-features': 'UseXpsForPrinting,UseXpsForPrintingFromPdf',
});

function normalizePrintOptions(raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  const colorMode = PRINT_COLOR_MODES.includes(value.colorMode) ? value.colorMode : DEFAULT_PRINT_OPTIONS.colorMode;
  const dpiNumber = Number(value.dpi);
  const dpi = PRINT_DPI_OPTIONS.includes(dpiNumber) ? dpiNumber : DEFAULT_PRINT_OPTIONS.dpi;
  return { colorMode, dpi };
}

function validatePrintOptions(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('打印模式设置无效');
  if (raw.colorMode !== undefined && !PRINT_COLOR_MODES.includes(raw.colorMode)) throw new Error('打印颜色模式无效');
  if (raw.dpi !== undefined && !PRINT_DPI_OPTIONS.includes(Number(raw.dpi))) throw new Error('打印精度无效');
  return normalizePrintOptions(raw);
}

/**
 * 生成 webContents.print 选项：不打印背景、缩放 100%、页边距 0、纸张按微米、不自动横向；
 * 黑白模式 color:false；dpi 仅在用户选定时传入。
 */
function buildWebContentsPrintOptions({ silent, deviceName, copies, landscape, widthMm, heightMm }, options) {
  const opts = normalizePrintOptions(options);
  const result = {
    silent: Boolean(silent),
    printBackground: false,
    color: opts.colorMode === 'color',
    deviceName: deviceName || undefined,
    copies,
    landscape: Boolean(landscape),
    scaleFactor: 100,
    margins: { marginType: 'none' },
    pageSize: { width: Math.round(widthMm * 1000), height: Math.round(heightMm * 1000) },
  };
  if (opts.dpi > 0) result.dpi = { horizontal: opts.dpi, vertical: opts.dpi };
  return result;
}

module.exports = {
  PRINT_COLOR_MODES,
  PRINT_DPI_OPTIONS,
  DEFAULT_PRINT_OPTIONS,
  PRINT_CHROMIUM_SWITCHES,
  normalizePrintOptions,
  validatePrintOptions,
  buildWebContentsPrintOptions,
};
