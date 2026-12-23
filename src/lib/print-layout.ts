function escapeHtmlText(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export const PRINT_LAYOUT_CSS = `
#erp-print-area {
  display: block !important;
  height: auto !important;
  gap: 0 !important;
}
.erp-print-sheet {
  position: relative !important;
  display: block !important;
  overflow: hidden !important;
  box-shadow: none !important;
  border: none !important;
  margin: 0 !important;
  page-break-after: auto !important;
  break-after: auto !important;
  page-break-inside: avoid !important;
  break-inside: avoid !important;
}
.erp-print-sheet:not(:last-child) {
  page-break-after: always !important;
  break-after: page !important;
}
`;

/** 尺寸转 CSS 毫米字符串（最多 3 位小数，避免 139.70000000000002mm 之类的浮点尾巴） */
export function cssMm(value: number): string {
  return `${Math.round(Number(value) * 1000) / 1000}mm`;
}

/**
 * 每页单据容器的精确毫米尺寸：
 * 序列化快照里的尺寸是计算后的像素值（如 139.7mm → 528px，241mm → 910.866px），
 * 打印 / PDF 时再以毫米强制覆盖，确保每个 .erp-print-sheet 恰好一页，针式连续纸多页打印不累计误差。
 */
export function printSheetSizeCss(widthMm: number, heightMm: number): string {
  const w = cssMm(widthMm);
  const h = cssMm(heightMm);
  return `
.erp-print-sheet {
  width: ${w} !important;
  height: ${h} !important;
  min-height: ${h} !important;
  max-height: ${h} !important;
  transform: none !important;
}
#erp-print-area { transform: none !important; }`;
}

/** 服务器矢量 PDF：@page 精确纸张尺寸 + 零页边距（页内留白由模板自身的页边距处理） */
export function pdfPageCss(widthMm: number, heightMm: number): string {
  return `@page { size: ${cssMm(widthMm)} ${cssMm(heightMm)}; margin: 0; }`;
}

// =========================================================================
// v2.1.19：针式打印「掉点 / 笔画断裂 / 像高速草稿」修复
// 根因：打印快照里存在半透明绘制（表头底色 rgba(248,250,252,0.72)、印章 opacity 0.85、
// Tailwind shadow-sm 半透明阴影），且 `print-color-adjust: exact` 强制把它们送进打印流。
// Windows 版 Chrome/Electron 对非 PostScript 打印机（针式驱动均为 GDI）输出时，PDFium 无法用 GDI
// 表达透明度，会把含透明度的区域（表格覆盖几乎整页）拍平成位图；位图里的文字是灰阶抗锯齿边缘，
// 驱动再把灰阶半色调抖动成稀疏点阵 → 字形缺点、像高速/草稿模式，驱动也按图形模式快速出纸。
// 另外近黑色（#111 / #111827）在部分驱动里同样会被半色调。
// 修复：打印输出一律纯黑 #000、无透明度 / 阴影 / 滤镜 / 变换 / 背景色，让文字以矢量字形发送。
// =========================================================================

// =========================================================================
// v2.1.21：针式打印「除粗体/大字外的文字都缺点、像打印机内置草稿字」真正根因与修复
// Chromium/Electron 在 Windows 上打印 = 生成 PDF → PDFium 转 EMF → GDI 驱动。PDFium 的
// CGdiPrinterDriver::DrawDeviceText 恒为 false（不发 ExtTextOut），文字一律走
// CFX_RenderDevice::DrawTextPath → GDI BeginPath/FillPath（字形轮廓填充），因此驱动的「字体替换表」
// 根本拿不到文字、无法替换成打印机字体。真正问题是：驱动在 180/360dpi 光栅化 GDI 路径填充时没有
// TrueType 的 hinting / dropout control，只填充「像素中心落在轮廓内」的点；系统宋体（SimSun）横笔
// 极细（约 0.03em，8.5pt 时 ≈0.25pt ≈ 0.6 个 180dpi 点），横笔整段丢失、竖笔保留（扫描件里「日」变成
// 「| |」、「本」变成「木」、「真」缺横），看起来就像打印机内置草稿字。加粗元素（店名、【销售单】、
// 合计行）是 SimSun 无粗体字面 → Skia 合成粗体，字形轮廓被外扩约 0.3–0.4pt，所以清晰；页脚「第1页/共1页」
// 未设字体 → 微软雅黑（笔画粗）也清晰。
// 修复：① 内置笔画较粗、开源可再分发的 CJK 字体（JHPrint Sans SC，源自 Noto Sans SC 500 字重，
// SIL OFL 1.1，GBK 全字符子集 woff2 ≈3MB），默认用于全部打印文字，并在所有打印路径等待字体加载；
// ② 可选「笔画补强」（默认关闭）：-webkit-text-stroke 让 Chromium 把字形外扩后再输出（PDF 中为外扩后的
// 填充轮廓），个别驱动仍缺点时再调高。内置字体 500 字重「一」横笔 0.104em，8.5pt 时 ≈2.2 个 180dpi 点。
// =========================================================================

export const PRINT_BUNDLED_FONT_FAMILY = 'JHPrint Sans SC';
/** 服务器 public 目录下的字体路径（网页 / 服务器 PDF 共用；Windows 客户端随安装包另带一份 desktop/fonts） */
export const PRINT_BUNDLED_FONT_URL = '/fonts/jh-print-sans.woff2';
export const PRINT_BUNDLED_FONT_STACK = `"${PRINT_BUNDLED_FONT_FAMILY}", "Microsoft YaHei", "微软雅黑", "SimHei", "Noto Sans CJK SC", "Noto Sans SC", sans-serif`;

/** @font-face：只声明 400 字重，粗体由浏览器合成（合成粗体会外扩字形，对针式更有利） */
export function printBundledFontFaceCss(src: string = PRINT_BUNDLED_FONT_URL): string {
  return `@font-face { font-family: "${PRINT_BUNDLED_FONT_FAMILY}"; src: url("${src}") format("woff2"); font-weight: 400; font-style: normal; font-display: block; }`;
}

export type PrintFontKey = 'bundled' | 'template' | 'simsun' | 'simhei' | 'yahei';

export const PRINT_FONT_OPTIONS: Array<{ key: PrintFontKey; label: string; family: string | null }> = [
  { key: 'bundled', label: '内置清晰字体（推荐针式）', family: PRINT_BUNDLED_FONT_STACK },
  { key: 'template', label: '模板字体（每个元素按模板设置）', family: null },
  { key: 'simsun', label: '系统宋体（横笔细，针式易缺点）', family: '"SimSun", "宋体", "NSimSun", "Songti SC", "Noto Serif CJK SC", "Noto Serif SC", serif' },
  { key: 'simhei', label: '系统黑体', family: '"SimHei", "黑体", "Heiti SC", "Noto Sans CJK SC", "Noto Sans SC", sans-serif' },
  { key: 'yahei', label: '系统微软雅黑', family: '"Microsoft YaHei", "微软雅黑", "PingFang SC", "Noto Sans CJK SC", "Noto Sans SC", sans-serif' },
];

/** v2.1.21 起换新键名：默认改为内置字体，旧版本保存的「模板/宋体」选择不再沿用 */
export const PRINT_FONT_STORAGE_KEY = 'jh-erp.print.font.v2121';
export const PRINT_BOLD_STORAGE_KEY = 'jh-erp.print.bold';
export const PRINT_STROKE_STORAGE_KEY = 'jh-erp.print.stroke';
export const PRINT_SYSTEM_DIALOG_STORAGE_KEY = 'jh-erp.print.systemDialog';

export function normalizePrintFontKey(raw: unknown): PrintFontKey {
  return PRINT_FONT_OPTIONS.some((o) => o.key === raw) ? (raw as PrintFontKey) : 'bundled';
}

/** 打印字体覆盖：'template' 返回 null（保持模板中每个元素自己的字体） */
export function resolvePrintFontFamily(key: PrintFontKey | null | undefined): string | null {
  return PRINT_FONT_OPTIONS.find((o) => o.key === key)?.family ?? null;
}

/** 模板元素字体：编辑器里的「JHPrint Sans SC / 内置清晰字体」展开成带回退的完整字体栈 */
export function resolveTemplateFontFamily(raw: string | null | undefined): string | null {
  if (!raw) return null;
  return raw.replace(/["']/g, '').trim() === PRINT_BUNDLED_FONT_FAMILY ? PRINT_BUNDLED_FONT_STACK : raw;
}

export type PrintStrokeKey = 'off' | 'light' | 'medium' | 'strong';
export const PRINT_STROKE_OPTIONS: Array<{ key: PrintStrokeKey; label: string; widthPt: number }> = [
  { key: 'off', label: '关闭（默认）', widthPt: 0 },
  { key: 'light', label: '轻', widthPt: 0.1 },
  { key: 'medium', label: '中', widthPt: 0.2 },
  { key: 'strong', label: '强', widthPt: 0.3 },
];
export function normalizePrintStrokeKey(raw: unknown): PrintStrokeKey {
  return PRINT_STROKE_OPTIONS.some((o) => o.key === raw) ? (raw as PrintStrokeKey) : 'off';
}

/** 笔画补强 CSS：按 #erp-print-area[data-print-stroke] 生效（属性随快照 HTML 一起传给 iframe / 客户端 / 服务器 PDF） */
export const PRINT_STROKE_CSS = PRINT_STROKE_OPTIONS.filter((o) => o.widthPt > 0)
  .map((o) => `#erp-print-area[data-print-stroke="${o.key}"], #erp-print-area[data-print-stroke="${o.key}"] * { -webkit-text-stroke: ${o.widthPt}pt #000 !important; }`)
  .join('\n');

/** 打印前等待内置字体真正可用（document.fonts.ready 之外再显式 load 一次，避免懒加载导致回退字体） */
export async function waitForPrintFonts(doc: Document | null | undefined, timeoutMs = 8000): Promise<boolean> {
  const fonts = (doc as (Document & { fonts?: FontFaceSet }) | null | undefined)?.fonts;
  if (!fonts) return false;
  const work = (async () => {
    try { await fonts.load(`16px "${PRINT_BUNDLED_FONT_FAMILY}"`, '销售单据日期0123456789'); } catch { /* 忽略，回退字体照常打印 */ }
    try { await fonts.ready; } catch { /* ignore */ }
    return fonts.check(`16px "${PRINT_BUNDLED_FONT_FAMILY}"`, '销售单');
  })();
  const timer = new Promise<boolean>((r) => setTimeout(() => r(false), timeoutMs));
  return Promise.race([work, timer]);
}

/**
 * 针式打印清晰输出 CSS（放在快照样式之后；用 #erp-print-area 前缀提高优先级以覆盖快照里逐元素的 !important）。
 * 纯黑文字与边框、无透明度 / 阴影 / 滤镜 / 变换 / 背景填充，不强制打印背景色（print-color-adjust: economy）。
 */
export const PRINT_CRISP_CSS = `
html, body { background: #fff !important; color: #000 !important; }
#erp-print-area, #erp-print-area * {
  color: #000 !important;
  opacity: 1 !important;
  filter: none !important;
  backdrop-filter: none !important;
  mix-blend-mode: normal !important;
  text-shadow: none !important;
  box-shadow: none !important;
  transform: none !important;
  will-change: auto !important;
  -webkit-print-color-adjust: economy !important;
  print-color-adjust: economy !important;
  -webkit-font-smoothing: none !important;
  font-smooth: never !important;
  text-rendering: geometricPrecision !important;
}
#erp-print-area *:not(img) {
  border-color: #000 !important;
  background-color: transparent !important;
  background-image: none !important;
}
#erp-print-area { background: transparent !important; }
${PRINT_STROKE_CSS}
`;

/** 浏览器隔离 iframe 打印文档（PrintOrderModal 使用；测试可直接渲染校验输出为纯黑矢量文字） */
export function buildBrowserPrintDocument(opts: { styleCss: string; html: string; widthMm: number; heightMm: number; nonceAttr?: string; fontUrl?: string; printFont?: PrintFontKey }): string {
  // v2.2.66：仅在选用内置字体（或模板元素显式指定 JHPrint Sans SC）时才注入 3MB @font-face
  const useBundled = !opts.printFont || opts.printFont === 'bundled' || (opts.printFont === 'template' && (opts.styleCss.includes(PRINT_BUNDLED_FONT_FAMILY) || /font-family\s*:[^;"']*JHPrint Sans SC/i.test(opts.html)));
  const bodyFontStack = useBundled
    ? PRINT_BUNDLED_FONT_STACK
    : (resolvePrintFontFamily(opts.printFont) || '"Microsoft YaHei", "微软雅黑", "SimSun", "宋体", sans-serif');
  // v2.2.66：非宽纸（高 >= 宽，如 A4 / 一等分 / 80mm 小票）恢复声明 @page size，避免每次回落默认纸型；
  // 宽 > 高的二等分/三等分仍保留仅 margin: 0，规避 Chromium 强制 90° 横向旋转。
  const pageRule = opts.heightMm >= opts.widthMm
    ? `@page { size: ${cssMm(opts.widthMm)} ${cssMm(opts.heightMm)}; margin: 0; }`
    : '@page { margin: 0; }';
  return `<!DOCTYPE html><html><head><meta charset="utf-8" /><style${opts.nonceAttr || ''}>
          ${useBundled ? printBundledFontFaceCss(opts.fontUrl || PRINT_BUNDLED_FONT_URL) : ''}
          ${opts.styleCss}
          * { box-sizing: border-box; }
          html, body { margin: 0; padding: 0; background: #fff; color: #000; font-family: ${bodyFontStack}; }
          ${pageRule}
          .tractor-holes-deco { display: none !important; }
          ${PRINT_LAYOUT_CSS}
          ${printSheetSizeCss(opts.widthMm, opts.heightMm)}
          ${PRINT_CRISP_CSS}
        </style></head><body>${opts.html}</body></html>`;
}


/** 报表/对账单自适应纸宽 CSS（高特异性覆盖 .jh-pdf-N 的 !important 固定像素宽度，避免右侧裁切） */
export const REPORT_FIT_WIDTH_CSS = [
  'html, body { width: auto !important; max-width: 100% !important; min-width: 0 !important; height: auto !important; }',
  'html body [class*="jh-pdf-"] { max-width: 100% !important; min-width: 0 !important; box-sizing: border-box !important; }',
  'html body div[class*="jh-pdf-"], html body section[class*="jh-pdf-"], html body table[class*="jh-pdf-"], html body thead[class*="jh-pdf-"], html body tbody[class*="jh-pdf-"], html body tfoot[class*="jh-pdf-"], html body tr[class*="jh-pdf-"], html body th[class*="jh-pdf-"], html body td[class*="jh-pdf-"] { height: auto !important; max-height: none !important; min-height: 0 !important; }',
  'html body > [class*="jh-pdf-"], html body > * { width: 100% !important; }',
  'html body [class*="jh-pdf-"].overflow-x-auto, html body div[class*="jh-pdf-"] { overflow: visible !important; }',
  'html body table[class*="jh-pdf-"], html body table { width: 100% !important; max-width: 100% !important; table-layout: auto !important; }',
  'html body th[class*="jh-pdf-"], html body td[class*="jh-pdf-"] { width: auto !important; padding: 4px 4px !important; font-size: 10.5px !important; line-height: 1.35 !important; white-space: normal !important; overflow-wrap: break-word !important; word-break: normal !important; }',
  'html body td.font-mono[class*="jh-pdf-"], html body td.text-right[class*="jh-pdf-"], html body td.whitespace-nowrap[class*="jh-pdf-"] { white-space: nowrap !important; word-break: normal !important; }',
].join('\n');

/** 报表/财务单浏览器回退 iframe 打印文档构造器（与桌面端 print-html 保持同一套页边距与自适应缩宽口径） */
export function buildReportBrowserPrintHtml(opts: {
  title: string;
  styleCss: string;
  html: string;
  nonceAttr?: string;
  pageMarginMm?: number;
  landscape?: boolean;
}): string {
  const marginMm = typeof opts.pageMarginMm === 'number' && Number.isFinite(opts.pageMarginMm) && opts.pageMarginMm >= 0
    ? Math.min(30, opts.pageMarginMm)
    : 10;
  const pageRule = opts.landscape
    ? `@page{size:landscape;margin:${cssMm(marginMm)};}`
    : `@page{margin:${cssMm(marginMm)};}`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtmlText(opts.title)}</title><style${opts.nonceAttr || ''}>
${pageRule}
body{background:#fff;color:#111;margin:0;padding:0;font-family:"Microsoft YaHei","PingFang SC",sans-serif;}
${opts.styleCss}
${REPORT_FIT_WIDTH_CSS}
</style></head><body>${opts.html}</body></html>`;
}
