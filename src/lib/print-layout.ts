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

export type PrintFontKey = 'template' | 'simsun' | 'simhei' | 'yahei';

export const PRINT_FONT_OPTIONS: Array<{ key: PrintFontKey; label: string; family: string | null }> = [
  { key: 'template', label: '默认（模板字体）', family: null },
  { key: 'simsun', label: '宋体', family: '"SimSun", "宋体", "NSimSun", "Songti SC", "Noto Serif CJK SC", "Noto Serif SC", serif' },
  { key: 'simhei', label: '黑体', family: '"SimHei", "黑体", "Heiti SC", "Noto Sans CJK SC", "Noto Sans SC", sans-serif' },
  { key: 'yahei', label: '微软雅黑', family: '"Microsoft YaHei", "微软雅黑", "PingFang SC", "Noto Sans CJK SC", "Noto Sans SC", sans-serif' },
];

export const PRINT_FONT_STORAGE_KEY = 'jh-erp.print.font';
export const PRINT_BOLD_STORAGE_KEY = 'jh-erp.print.bold';

export function normalizePrintFontKey(raw: unknown): PrintFontKey {
  return PRINT_FONT_OPTIONS.some((o) => o.key === raw) ? (raw as PrintFontKey) : 'template';
}

/** 打印字体覆盖：'template' 返回 null（保持模板中每个元素自己的字体） */
export function resolvePrintFontFamily(key: PrintFontKey | null | undefined): string | null {
  return PRINT_FONT_OPTIONS.find((o) => o.key === key)?.family ?? null;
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
`;

/** 浏览器隔离 iframe 打印文档（PrintOrderModal 使用；测试可直接渲染校验输出为纯黑矢量文字） */
export function buildBrowserPrintDocument(opts: { styleCss: string; html: string; widthMm: number; heightMm: number; nonceAttr?: string }): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8" /><style${opts.nonceAttr || ''}>
          ${opts.styleCss}
          * { box-sizing: border-box; }
          html, body { margin: 0; padding: 0; background: #fff; color: #000; font-family: "SimSun", "Microsoft YaHei", sans-serif; }
          @page { margin: 0; }
          .tractor-holes-deco { display: none !important; }
          ${PRINT_LAYOUT_CSS}
          ${printSheetSizeCss(opts.widthMm, opts.heightMm)}
          ${PRINT_CRISP_CSS}
        </style></head><body>${opts.html}</body></html>`;
}
