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
/**
 * v2.1.21 打印引擎：native = Windows 原生 GDI（ExtTextOutW 真实文字，默认宋体，推荐针式）；
 * chromium = 浏览器（Chromium/PDFium，文字为填充轮廓，配合内置清晰字体）。Windows 上默认 native。
 */
const PRINT_ENGINES = ['native', 'chromium'];
const DEFAULT_PRINT_OPTIONS = Object.freeze({ colorMode: 'mono', dpi: 0, engine: 'native' });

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
  const engine = PRINT_ENGINES.includes(value.engine) ? value.engine : DEFAULT_PRINT_OPTIONS.engine;
  return { colorMode, dpi, engine };
}

function validatePrintOptions(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('打印模式设置无效');
  if (raw.colorMode !== undefined && !PRINT_COLOR_MODES.includes(raw.colorMode)) throw new Error('打印颜色模式无效');
  if (raw.dpi !== undefined && !PRINT_DPI_OPTIONS.includes(Number(raw.dpi))) throw new Error('打印精度无效');
  if (raw.engine !== undefined && !PRINT_ENGINES.includes(raw.engine)) throw new Error('打印引擎无效');
  return normalizePrintOptions(raw);
}

/**
 * 生成 webContents.print 选项：不打印背景、缩放 100%、页边距 0、纸张按微米、不自动横向；
 * 黑白模式 color:false；dpi 仅在用户选定时传入。
 */
function buildWebContentsPrintOptions({ silent, deviceName, copies, landscape, widthMm, heightMm, pageMarginMm = 0 }, options) {
  const opts = normalizePrintOptions(options);
  const result = {
    silent: Boolean(silent),
    printBackground: false,
    color: opts.colorMode === 'color',
    deviceName: deviceName || undefined,
    copies,
    landscape: Boolean(landscape),
    scaleFactor: 100,
    margins: Number(pageMarginMm) > 0 ? { marginType: 'default' } : { marginType: 'none' },
    pageSize: { width: Math.round(widthMm * 1000), height: Math.round(heightMm * 1000) },
  };
  if (opts.dpi > 0) result.dpi = { horizontal: opts.dpi, vertical: opts.dpi };
  return result;
}

/**
 * v2.1.21：针式打印字形缺点的真正根因——PDFium 在 Windows 打印时把文字以 GDI 路径（BeginPath/FillPath）
 * 写入 EMF（CGdiPrinterDriver::DrawDeviceText 恒为 false，不发 ExtTextOut，驱动字体替换表无从替换），
 * 驱动在 180/360dpi 光栅化路径时没有 TrueType 的 dropout control，系统宋体极细的横笔（≈0.6 点宽）整段丢失。
 * 客户端随安装包内置笔画较粗的 JHPrint Sans SC（源自 Noto Sans SC 500，OFL 1.1）并以 data: URL 内联，
 * 另加可选「笔画补强」CSS（默认关闭）（-webkit-text-stroke，Chromium 输出外扩后的字形轮廓）。
 */
const PRINT_BUNDLED_FONT_FAMILY = 'JHPrint Sans SC';
const PRINT_BUNDLED_FONT_STACK = `"${PRINT_BUNDLED_FONT_FAMILY}", "Microsoft YaHei", "微软雅黑", "SimHei", sans-serif`;
const DESKTOP_PRINT_FONT_STACKS = Object.freeze({
  bundled: PRINT_BUNDLED_FONT_STACK,
  template: '"Microsoft YaHei", "微软雅黑", "SimSun", "宋体", sans-serif',
  simsun: '"SimSun", "宋体", "NSimSun", serif',
  simhei: '"SimHei", "黑体", sans-serif',
  yahei: '"Microsoft YaHei", "微软雅黑", sans-serif',
});
function resolveDesktopPrintFontStack(printFont) {
  return DESKTOP_PRINT_FONT_STACKS[printFont] || PRINT_BUNDLED_FONT_STACK;
}
function shouldInjectBundledFont(printFont, html = '') {
  if (!printFont || printFont === 'bundled') return true;
  if (printFont === 'template') return typeof html === 'string' && html.includes(PRINT_BUNDLED_FONT_FAMILY);
  return false;
}
const PRINT_STROKE_WIDTHS = Object.freeze({ light: 0.1, medium: 0.2, strong: 0.3 });
/** 与 src/lib/print-layout.ts PRINT_STROKE_CSS 一致（网页把 data-print-stroke 写在 #erp-print-area 上） */
const PRINT_STROKE_CSS = Object.entries(PRINT_STROKE_WIDTHS)
  .map(([key, w]) => `#erp-print-area[data-print-stroke="${key}"], #erp-print-area[data-print-stroke="${key}"] * { -webkit-text-stroke: ${w}pt #000 !important; }`)
  .join('\n');

let bundledFontCssCache = null;
/** 读取随安装包携带的字体（asar 内可直接 fs.readFileSync），生成内联 @font-face；缺失时返回空串（回退系统字体） */
function bundledFontFaceCss(fs, fontPath) {
  if (bundledFontCssCache !== null) return bundledFontCssCache;
  try {
    const b64 = fs.readFileSync(fontPath).toString('base64');
    bundledFontCssCache = `@font-face { font-family: "${PRINT_BUNDLED_FONT_FAMILY}"; src: url("data:font/woff2;base64,${b64}") format("woff2"); font-weight: 400; font-style: normal; font-display: block; }`;
  } catch {
    bundledFontCssCache = '';
  }
  return bundledFontCssCache;
}

/** 在打印窗口里等待字体加载完成（返回内置字体是否可用） */
const WAIT_FONTS_SCRIPT = `(async () => {
  try { await document.fonts.load('16px "${PRINT_BUNDLED_FONT_FAMILY}"', '销售单据日期0123456789'); } catch (e) {}
  try { await document.fonts.ready; } catch (e) {}
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  return document.fonts.check('16px "${PRINT_BUNDLED_FONT_FAMILY}"', '销售单');
})()`;

module.exports = {
  PRINT_BUNDLED_FONT_FAMILY,
  PRINT_BUNDLED_FONT_STACK,
  resolveDesktopPrintFontStack,
  shouldInjectBundledFont,
  PRINT_STROKE_CSS,
  WAIT_FONTS_SCRIPT,
  bundledFontFaceCss,
  PRINT_COLOR_MODES,
  PRINT_DPI_OPTIONS,
  PRINT_ENGINES,
  DEFAULT_PRINT_OPTIONS,
  PRINT_CHROMIUM_SWITCHES,
  normalizePrintOptions,
  validatePrintOptions,
  buildWebContentsPrintOptions,
};
